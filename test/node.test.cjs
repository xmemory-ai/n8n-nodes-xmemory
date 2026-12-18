// The built node run end to end, its HTTP transport stubbed (`npm run build` first).
// node:test and node:assert only, so the package gains no dependency.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// n8n-workflow loads isolated-vm, a native module without a build for every Node a contributor runs, for its opt-in
// expression sandbox. These runs evaluate expressions only with n8n's default evaluator, which needs none, so a
// stand-in keeps the tests runnable on any Node.
const isolatedVm = require.resolve('isolated-vm');
const standIn = new Module(isolatedVm);
standIn.filename = isolatedVm;
standIn.loaded = true;
standIn.exports = {};
require.cache[isolatedVm] = standIn;

const { NodeApiError, NodeHelpers, Workflow } = require('n8n-workflow');
const { Xmemory } = require('../dist/nodes/Xmemory/Xmemory.node.js');
const { JSON_SCHEMA_DEPRECATION, LONE_SURROGATE_REFUSAL } = require('../dist/nodes/Xmemory/instanceSchema.js');

const NODE = { id: 'n1', name: 'Xmemory', type: 'n8n-nodes-xmemory.xmemory', typeVersion: 1, position: [0, 0], parameters: {} };
// Example details only: the node passes on whatever object the API sends.
const REJECTION = { summary: 'Example details.', items: [{ field: 'stage', note: 'example' }] };
const REFUSED = { code: 'VALIDATION_ERROR', message: 'Rejected.', details: { rejection: REJECTION } };

// A run of the node over `items` items: `params` are its parameters, or the function giving an item's parameters by its
// index, and `answer` what the transport does with each request, given the request and its item's index. `parameters`
// are the node's parameters as the workflow stores them, an expression as its "=" text. `hints` are the hints'
// messages, in order; `added` the hint objects as the node gave them.
async function run(params, answer, { continueOnFail = false, items = 1, hinting = true, parameters = {} } = {}) {
	const requests = [];
	const hints = [];
	const added = [];
	const ctx = {
		getInputData: () => Array.from({ length: items }, () => ({ json: {} })),
		getNodeParameter: (name, item, fallback) => {
			const given = typeof params === 'function' ? params(item) : params;
			return name in given ? given[name] : fallback;
		},
		getCredentials: async () => ({ baseUrl: 'https://api.example.test/' }),
		getNode: () => ({ ...NODE, parameters }),
		continueOnFail: () => continueOnFail,
		// An older n8n host's context has no addExecutionHints (`hinting: false`).
		...(hinting
			? {
					addExecutionHints: (...hinted) => {
						added.push(...hinted);
						hints.push(...hinted.map((hint) => hint.message));
					},
				}
			: {}),
		helpers: {
			httpRequestWithAuthentication: async function (_credentials, options) {
				requests.push(options);
				return answer(options, requests.length - 1);
			},
		},
	};
	let output;
	let thrown;
	try {
		output = await new Xmemory().execute.call(ctx);
	} catch (error) {
		thrown = error;
	}
	return { output, thrown, requests, hints, added };
}

// The HTTP helper's own error for an HTTP 400 answer: a NodeApiError holding the answer's body.
function refusedOverHttp(body) {
	const error = new NodeApiError(
		NODE,
		{ message: 'Request failed with status code 400', httpCode: '400' },
		{ httpCode: '400' },
	);
	error.context.data = body;
	return error;
}

const WRITE = { operation: 'write', instanceId: 'i1', text: 'A teal gadget.', extractionLogic: 'fast', traceId: '' };

// What n8n's default expression evaluator gives for `expression` on an item whose JSON is `json`, in a workflow whose
// time zone is New York.
function evaluated(expression, json) {
	const described = () => ({ description: { properties: [] } });
	const nodeTypes = { getByName: described, getByNameAndVersion: described, getKnownTypes: () => ({}) };
	const workflow = new Workflow({
		id: 'w1',
		name: 'Writes',
		nodes: [NODE],
		connections: {},
		active: false,
		nodeTypes,
		settings: { timezone: 'America/New_York' },
	});
	return workflow.expression.getParameterValue(expression, null, 0, 0, NODE.name, [{ json }], 'manual', {});
}

test('a write refused over HTTP throws the legible message with the rejection, on the same error', async () => {
	// The second item's write is refused: the error the node throws is the HTTP helper's own, of that item.
	let refused;
	const { thrown } = await run(
		WRITE,
		(_options, index) => {
			if (index === 0) {
				return { items: [{ write_id: 'w1' }] };
			}
			refused = refusedOverHttp({ errors: [REFUSED] });
			throw refused;
		},
		{ items: 2 },
	);
	assert.equal(thrown, refused);
	assert.equal(thrown.httpCode, '400');
	assert.match(thrown.message, /Rejected\./);
	// After the HTTP helper's own description, when it has one.
	assert.ok(thrown.description.endsWith(JSON.stringify(REJECTION, null, 2)), thrown.description);
	assert.equal(thrown.context.itemIndex, 1);
});

test('a write refused inside a 200 envelope stops with the legible message and the whole rejection', async () => {
	// The second item's write is refused: the error names that item, as an HTTP refusal's does.
	const { thrown } = await run(
		WRITE,
		(_options, index) => (index === 0 ? { items: [{ write_id: 'w1' }] } : { errors: [REFUSED] }),
		{ items: 2 },
	);
	// An upstream refusal, so a NodeApiError, as the repository's node guide asks.
	assert.ok(thrown instanceof NodeApiError);
	assert.equal(thrown.httpCode, '200');
	assert.match(thrown.message, /Rejected\./);
	assert.equal(thrown.description, JSON.stringify(REJECTION, null, 2));
	assert.equal(thrown.context.itemIndex, 1);
});

test('Continue On Fail keeps the rejection of a write refused inside a 200 envelope', async () => {
	const { output } = await run(WRITE, () => ({ errors: [REFUSED] }), { continueOnFail: true });
	const [[item]] = output;
	assert.equal(item.json.status, 'error');
	assert.deepEqual(item.json.rejection, REJECTION);
});

test('Continue On Fail keeps the rejection of a write refused over HTTP', async () => {
	const { output } = await run(
		WRITE,
		() => {
			throw refusedOverHttp({ errors: [REFUSED] });
		},
		{ continueOnFail: true },
	);
	assert.deepEqual(output[0][0].json.rejection, REJECTION);
});

// A refused first write does not end the run under Continue On Fail: the second write is still sent, and each output
// item keeps its own index.
for (const [how, refuse] of [
	['over HTTP', () => {
		throw refusedOverHttp({ errors: [REFUSED] });
	}],
	['inside a 200 envelope', () => ({ errors: [REFUSED] })],
]) {
	test(`Continue On Fail sends the next write after one refused ${how}, each output in its item's place`, async () => {
		const { output, requests } = await run(
			(item) => ({ ...WRITE, text: item === 0 ? 'A refused gadget.' : 'A teal gadget.' }),
			(_options, index) => (index === 0 ? refuse() : { items: [{ write_id: 'w2' }] }),
			{ continueOnFail: true, items: 2 },
		);
		assert.deepEqual(
			requests.map((request) => request.body.text),
			['A refused gadget.', 'A teal gadget.'],
		);
		const [[refused, stored]] = output;
		assert.equal(refused.json.status, 'error');
		assert.deepEqual(refused.json.rejection, REJECTION);
		assert.equal(refused.pairedItem.item, 0);
		assert.equal(stored.json.write_id, 'w2');
		assert.equal(stored.pairedItem.item, 1);
	});
}

// A write saved while the node showed Extraction Logic keeps the parameter's value, which n8n drops for a parameter
// the node no longer declares, and the write sends the text alone.
for (const choice of ['fast', 'deep']) {
	test(`a write saved with Extraction Logic ${choice} keeps its saved value`, () => {
		const { description } = new Xmemory();
		const saved = { operation: 'write', instanceId: 'i1', text: 'A teal gadget.', extractionLogic: choice };
		const loaded = NodeHelpers.getNodeParameters(
			description.properties,
			saved,
			false,
			false,
			{ ...NODE, parameters: saved },
			description,
		);
		assert.equal(loaded.extractionLogic, choice);
	});

	test(`a write whose saved Extraction Logic is ${choice} sends no extraction setting`, async () => {
		const { requests, thrown, output } = await run({ ...WRITE, extractionLogic: choice }, () => ({
			items: [{ write_id: 'w1' }],
		}));
		assert.equal(requests.length, 1);
		assert.deepEqual(requests[0].body, { text: 'A teal gadget.' });
		// The write succeeds: nothing thrown once its request is sent, and its id in the output.
		assert.equal(thrown, undefined);
		assert.equal(output[0][0].json.write_id, 'w1');
	});
}

test('a write sends the Locale, Time Zone and Reference Date given, trimmed, and none left empty', async () => {
	const given = { ...WRITE, locale: ' en-GB ', timeZone: 'Europe/London', referenceDate: '2026-03-04' };
	const { requests, thrown } = await run(given, () => ({ items: [{ write_id: 'w1' }] }));
	assert.equal(thrown, undefined);
	assert.deepEqual(requests[0].body, {
		text: 'A teal gadget.',
		locale: 'en-GB',
		timezone: 'Europe/London',
		reference_date: '2026-03-04',
	});

	const stored = () => ({ items: [{ write_id: 'w1' }] });
	const empty = await run({ ...WRITE, locale: '', timeZone: '  ', referenceDate: '' }, stored);
	const saved = await run(WRITE, stored);
	// What an expression gives on an item without the field it reads.
	const undefinedGiven = await run({ ...WRITE, locale: undefined, timeZone: undefined, referenceDate: undefined }, stored);
	const nullGiven = await run({ ...WRITE, locale: null, timeZone: null, referenceDate: null }, stored);
	assert.deepEqual(empty.requests[0].body, { text: 'A teal gadget.' });
	assert.deepEqual(saved.requests[0].body, { text: 'A teal gadget.' });
	assert.deepEqual(undefinedGiven.requests[0].body, { text: 'A teal gadget.' });
	assert.deepEqual(nullGiven.requests[0].body, { text: 'A teal gadget.' });
});

test('each item of a write sends its own Locale, Time Zone and Reference Date, each only when filled in', async () => {
	const perItem = [
		{ ...WRITE, text: 'First.', locale: 'en-GB', timeZone: '', referenceDate: '2026-03-04' },
		{ ...WRITE, text: 'Second.', locale: '', timeZone: 'Asia/Tokyo' },
	];
	const { requests, thrown } = await run((item) => perItem[item], () => ({ items: [{ write_id: 'w1' }] }), { items: 2 });
	assert.equal(thrown, undefined);
	assert.deepEqual(
		requests.map((request) => request.body),
		[
			{ text: 'First.', locale: 'en-GB', reference_date: '2026-03-04' },
			{ text: 'Second.', timezone: 'Asia/Tokyo' },
		],
	);
});

test('a Reference Date is sent only as a day written YYYY-MM-DD, and anything else stops its item', async () => {
	const vm = require('node:vm');
	const stored = () => ({ items: [{ write_id: 'w1' }] });
	const spaced = await run({ ...WRITE, timeZone: 'Asia/Tokyo', referenceDate: ' 2026-03-04 ' }, stored);
	assert.deepEqual(spaced.requests[0].body, { text: 'A teal gadget.', timezone: 'Asia/Tokyo', reference_date: '2026-03-04' });
	// `{{ $now }}` gives a Luxon DateTime, and an expression may give a JS Date, from another realm too: the node cannot
	// be sure which day either falls on under xmemory's time-zone rules, so neither is sent. Nor is a number, which the
	// API would read as seconds since 1970, a list, or text of another shape. The DateTimes are n8n's own, built by its
	// evaluator.
	const refused = [
		[evaluated("={{ DateTime.fromISO('2026-03-04T23:30:00', { zone: 'Europe/London' }) }}", {}), 'a date or other object'],
		[evaluated("={{ DateTime.invalid('unparsable') }}", {}), 'a date or other object'],
		[vm.runInNewContext('new Date("2026-03-04T23:30:00Z")'), 'a date or other object'],
		[0, 'the number 0'],
		[[], 'a list'],
		['0', '"0"'],
		['2026-3-4', '"2026-3-4"'],
	];
	for (const [referenceDate, given] of refused) {
		const { thrown, requests } = await run({ ...WRITE, timeZone: 'America/Vancouver', referenceDate }, stored);
		assert.equal(requests.length, 0);
		assert.equal(
			thrown.message,
			`Reference Date must be a day written YYYY-MM-DD, such as 2026-03-04 or {{ $now.toISODate() }}, not ${given}. Leave it empty to date the write by the day it arrives.`,
		);
	}
	// Continue On Fail gives the refused item its error, and the next item is written.
	const perItem = [
		{ ...WRITE, referenceDate: new Date('2026-03-04T23:30:00Z') },
		{ ...WRITE, referenceDate: '2026-03-05' },
	];
	const { output, requests } = await run((item) => perItem[item], stored, { continueOnFail: true, items: 2 });
	assert.match(output[0][0].json.error, /^Reference Date must be a day written YYYY-MM-DD/);
	assert.deepEqual(
		requests.map((request) => request.body),
		[{ text: 'A teal gadget.', reference_date: '2026-03-05' }],
	);
});

test("a Reference Date expression that gives no day stops its item, read through n8n's evaluator, and an empty field or blank expression sends none", async () => {
	const stored = () => ({ items: [{ write_id: 'w1' }] });
	const converted = '={{ DateTime.fromISO($json.documentDate).toISODate() }}';
	// A date the expression cannot read gives null, a field the item lacks gives undefined (as n8n's opt-in sandbox does
	// for `{{ $now.toISODate() }}`), and an expression may give empty text: each would date the write by its arrival.
	const lost = [
		[converted, { documentDate: '2026-02-30' }],
		['={{ $json.documentDate }}', {}],
		["={{ '' }}", {}],
	];
	for (const [expression, json] of lost) {
		const referenceDate = evaluated(expression, json);
		const { thrown, requests } = await run({ ...WRITE, referenceDate }, stored, { parameters: { referenceDate: expression } });
		assert.equal(requests.length, 0);
		assert.equal(
			thrown.message,
			"Reference Date's expression gave no day for this item. Make it give a day written YYYY-MM-DD, such as 2026-03-04, or leave the field empty to date the write by the day it arrives.",
		);
	}
	const day = evaluated(converted, { documentDate: '2026-02-28' });
	const read = await run({ ...WRITE, referenceDate: day }, stored, { parameters: { referenceDate: converted } });
	assert.deepEqual(read.requests[0].body, { text: 'A teal gadget.', reference_date: '2026-02-28' });
	// A field left empty, or switched to Expression and left blank (stored as "=" alone, or with spaces), sends none.
	for (const blank of ['', '=', '= ']) {
		const referenceDate = blank === '' ? '' : evaluated(blank, {});
		const empty = await run({ ...WRITE, referenceDate }, stored, { parameters: { referenceDate: blank } });
		assert.equal(empty.thrown, undefined);
		assert.deepEqual(empty.requests[0].body, { text: 'A teal gadget.' });
	}
});

test('a Locale or Time Zone given as anything but text stops its item, never sent as other text or left out', async () => {
	const stored = () => ({ items: [{ write_id: 'w1' }] });
	const zones = '={{ $json.zones }}';
	const refused = [
		['timeZone', evaluated(zones, { zones: [] }), 'Time Zone must be text, such as Europe/Paris, not a list.'],
		['timeZone', evaluated(zones, { zones: ['Asia/Tokyo'] }), 'Time Zone must be text, such as Europe/Paris, not a list.'],
		['timeZone', 0, 'Time Zone must be text, such as Europe/Paris, not the number 0.'],
		['locale', ['en-GB'], 'Locale must be text, such as en-GB, not a list.'],
		['locale', { tag: 'en-GB' }, 'Locale must be text, such as en-GB, not an object.'],
	];
	for (const [field, value, message] of refused) {
		const { thrown, requests } = await run({ ...WRITE, [field]: value }, stored);
		assert.equal(requests.length, 0);
		assert.equal(thrown.message, `${message} Leave it empty to send none.`);
	}
});

test('a write option refused on a later item names that item, so n8n points at the item it came from', async () => {
	const stored = () => ({ items: [{ write_id: 'w1' }] });
	for (const refused of [{ referenceDate: 0 }, { locale: ['en-GB'] }, { timeZone: [] }]) {
		const perItem = [WRITE, { ...WRITE, ...refused }];
		const { thrown, requests } = await run((item) => perItem[item], stored, { items: 2 });
		assert.equal(requests.length, 1);
		assert.equal(thrown.context.itemIndex, 1);
	}
	// A Reference Date expression that gives the second item no day names that item too.
	const expression = '={{ $json.documentDate }}';
	const perItem = [
		{ ...WRITE, referenceDate: evaluated(expression, { documentDate: '2026-03-04' }) },
		{ ...WRITE, referenceDate: evaluated(expression, {}) },
	];
	const { thrown, requests } = await run((item) => perItem[item], stored, { items: 2, parameters: { referenceDate: expression } });
	assert.equal(requests.length, 1);
	assert.match(thrown.message, /^Reference Date's expression gave no day for this item\./);
	assert.equal(thrown.context.itemIndex, 1);
});

test('Locale, Time Zone and Reference Date load for Write and for no other operation', () => {
	const { description } = new Xmemory();
	const options = { locale: 'en-GB', timeZone: 'Europe/London', referenceDate: '2026-03-04' };
	const loaded = (saved) =>
		NodeHelpers.getNodeParameters(
			description.properties,
			saved,
			false,
			false,
			{ ...NODE, parameters: saved },
			description,
		);
	const write = loaded({ ...WRITE, ...options });
	assert.deepEqual({ locale: write.locale, timeZone: write.timeZone, referenceDate: write.referenceDate }, options);
	const others = [
		{ operation: 'read', instanceId: 'i1', query: 'What is teal?' },
		{ operation: 'create_instance', instanceName: 'Gadgets', schemaText: 'objects: {}' },
	];
	for (const other of others) {
		const kept = loaded({ ...other, ...options });
		for (const name of Object.keys(options)) {
			assert.ok(!(name in kept), `${other.operation} kept ${name}`);
		}
	}
});

test('Extraction Logic is not shown', () => {
	const shown = new Xmemory().description.properties.filter((property) => property.name === 'extractionLogic');
	assert.deepEqual(shown.map((property) => property.type), ['hidden']);
});

test('Extraction Logic belongs to Write alone, as it did when it was shown', () => {
	const { description } = new Xmemory();
	const saved = { operation: 'read', instanceId: 'i1', query: 'What is teal?', extractionLogic: 'deep' };
	const loaded = NodeHelpers.getNodeParameters(
		description.properties,
		saved,
		false,
		false,
		{ ...NODE, parameters: saved },
		description,
	);
	assert.ok(!('extractionLogic' in loaded), 'a read kept an Extraction Logic value');
});

test("a stored write's warnings become hints, each in its order, beside the write's output", async () => {
	const { hints, added, output, thrown } = await run(WRITE, () => ({
		items: [{ write_id: 'w1' }],
		warnings: [
			{ code: 'EXAMPLE_WARNING', message: 'A first note on the write.' },
			{ code: 'EXAMPLE_WARNING', message: 'A second note on the write.' },
		],
	}));
	assert.deepEqual(hints, ['A first note on the write.', 'A second note on the write.']);
	// Shown as warnings in the output pane, where the workflow author reads the write's result.
	assert.deepEqual(
		added.map(({ type, location }) => ({ type, location })),
		[
			{ type: 'warning', location: 'outputPane' },
			{ type: 'warning', location: 'outputPane' },
		],
	);
	assert.equal(thrown, undefined);
	assert.deepEqual(output, [[{ json: { write_id: 'w1' }, pairedItem: { item: 0 } }]]);
});

const CREATE = { operation: 'create_instance', clusterId: 'c1', instanceName: 'Tickets', schemaFormat: 'json' };

test('Create Instance sends XMD written as JSON as the parsed object', async () => {
	const schema = {
		objects: { Ticket: { fields: { code: { type: 'str', required: true } }, primary_key: ['code'] } },
		relations: {},
	};
	const { requests, hints, thrown, output } = await run({ ...CREATE, schemaText: JSON.stringify(schema) }, () => ({
		items: [{ id: 'inst-1' }],
	}));
	assert.deepEqual(JSON.parse(requests[0].body).instance_schema, { yml: { value: schema } });
	assert.equal(requests[0].headers['Content-Type'], 'application/json');
	assert.deepEqual(hints, []);
	assert.equal(thrown, undefined);
	assert.equal(output[0][0].json.id, 'inst-1');
});

test('Create Instance sends each number of XMD written as JSON by its own token', async () => {
	const text =
		'{"objects": {"Gauge": {"fields": {"weight": {"type": "float", "default": 1.0}, ' +
		'"serial": {"type": "int", "default": 9007199254740993}}, "primary_key": ["serial"]}}, "relations": {}}';
	const { requests, thrown, output } = await run({ ...CREATE, schemaText: text }, () => ({ items: [{ id: 'inst-1' }] }));
	assert.ok(requests[0].body.includes('"weight": {"type": "float", "default": 1.0}'), requests[0].body);
	assert.ok(requests[0].body.includes('"default": 9007199254740993}'), requests[0].body);
	assert.equal(thrown, undefined);
	assert.equal(output[0][0].json.id, 'inst-1');
});

test("Create Instance's deprecation hint reaches the error when the API refuses the schema", async () => {
	const legacy = JSON.stringify({ type: 'object', properties: { code: { type: 'string' } } });
	const { thrown, hints } = await run({ ...CREATE, schemaText: legacy }, () => {
		throw refusedOverHttp({ errors: [{ code: 'INVALID_INPUT', message: 'The schema is not valid.' }] });
	});
	assert.equal(hints.length, 1);
	assert.ok(thrown.description.includes(hints[0]), thrown.description);
});

test("Create Instance's deprecation hint reaches an HTTP error that carries no xmemory envelope", async () => {
	// A gateway's 502, say: the HTTP helper's own error, whose diagnostics are kept beside the hint.
	const legacy = JSON.stringify({ type: 'object', properties: { code: { type: 'string' } } });
	let failed;
	const { thrown, hints } = await run({ ...CREATE, schemaText: legacy }, () => {
		failed = new NodeApiError(
			NODE,
			{ message: 'Bad Gateway', httpCode: '502' },
			{ httpCode: '502', description: 'Upstream down.' },
		);
		throw failed;
	});
	assert.equal(hints.length, 1);
	assert.equal(thrown, failed);
	assert.equal(thrown.httpCode, '502');
	assert.equal(thrown.description, `Upstream down.\n\n${hints[0]}`);
});

test('Create Instance refuses XMD written as JSON that holds a lone surrogate, before any request', async () => {
	const text =
		'{"objects": {"Ticket": {"fields": {"code": {"type": "str", "default": "a\\ud800b"}}}}, "relations": {}}';
	const { thrown, requests } = await run({ ...CREATE, schemaText: text }, () => ({ items: [{ id: 'inst-1' }] }));
	assert.equal(requests.length, 0);
	assert.equal(thrown.message, LONE_SURROGATE_REFUSAL);
	const { output } = await run({ ...CREATE, schemaText: text }, () => ({ items: [{ id: 'inst-1' }] }), {
		continueOnFail: true,
	});
	assert.equal(output[0][0].json.error, LONE_SURROGATE_REFUSAL);
});

test("Continue On Fail gives each item its own hints: a failed YAML item none of an earlier one's", async () => {
	const legacy = JSON.stringify({ type: 'object', properties: { code: { type: 'string' } } });
	const { output } = await run(
		(item) =>
			item === 0
				? { ...CREATE, schemaText: legacy }
				: { ...CREATE, schemaFormat: 'yml', schemaText: 'objects: {}' },
		(_options, index) => {
			if (index === 0) {
				return { items: [{ id: 'inst-1' }] };
			}
			throw refusedOverHttp({ errors: [{ code: 'INVALID_INPUT', message: 'The schema is not valid.' }] });
		},
		{ continueOnFail: true, items: 2 },
	);
	assert.equal(output[0][0].json.id, 'inst-1');
	assert.equal(output[0][1].json.hints, undefined);
	assert.equal(output[0][1].pairedItem.item, 1);
});

test("Create Instance's deprecation hint reaches the item Continue On Fail emits when the API refuses the schema", async () => {
	const legacy = JSON.stringify({ type: 'object', properties: { code: { type: 'string' } } });
	const { output } = await run(
		{ ...CREATE, schemaText: legacy },
		() => {
			throw refusedOverHttp({ errors: [{ code: 'INVALID_INPUT', message: 'The schema is not valid.' }] });
		},
		{ continueOnFail: true },
	);
	assert.deepEqual(output[0][0].json.hints, [JSON_SCHEMA_DEPRECATION]);
});

test("Create Instance and a write run on an older n8n host whose context has no addExecutionHints", async () => {
	// The hint is left out there, and the request that went out is not stopped after it went.
	const legacy = JSON.stringify({ type: 'object', properties: { code: { type: 'string' } } });
	const created = await run({ ...CREATE, schemaText: legacy }, () => ({ items: [{ id: 'inst-1' }] }), {
		hinting: false,
	});
	assert.equal(created.thrown, undefined);
	assert.equal(created.output[0][0].json.id, 'inst-1');
	const written = await run(
		WRITE,
		() => ({ items: [{ write_id: 'w1' }], warnings: [{ code: 'EXAMPLE_WARNING', message: 'A note.' }] }),
		{ hinting: false },
	);
	assert.equal(written.thrown, undefined);
	assert.deepEqual(written.output, [[{ json: { write_id: 'w1' }, pairedItem: { item: 0 } }]]);
});

test("a structured refusal of a legacy schema keeps the HTTP helper's description beside the hint", async () => {
	const legacy = JSON.stringify({ type: 'object', properties: { code: { type: 'string' } } });
	let refused;
	const { thrown, hints } = await run({ ...CREATE, schemaText: legacy }, () => {
		refused = new NodeApiError(
			NODE,
			{ message: 'Request failed with status code 422', httpCode: '422' },
			{ httpCode: '422', description: 'The helper said this.' },
		);
		refused.context.data = { errors: [{ code: 'INVALID_INPUT', message: 'The schema is not valid.' }] };
		throw refused;
	});
	assert.equal(thrown, refused);
	assert.equal(hints.length, 1);
	assert.equal(thrown.description, `The helper said this.\n\n${hints[0]}`);
});

// An HTTP error thrown by another installed copy of n8n-workflow: no NodeApiError of this node's own.
class ForeignApiError extends Error {
	constructor(description, data) {
		super('Request failed with status code 422');
		this.name = 'NodeApiError';
		this.httpCode = '422';
		this.description = description;
		this.context = data === undefined ? {} : { data };
	}
}

test("a refusal from another n8n-workflow copy keeps the helper's description beside the hint, structured or not", async () => {
	const legacy = JSON.stringify({ type: 'object', properties: { code: { type: 'string' } } });
	const structured = await run({ ...CREATE, schemaText: legacy }, () => {
		throw new ForeignApiError('The helper said this.', {
			errors: [{ code: 'INVALID_INPUT', message: 'The schema is not valid.' }],
		});
	});
	assert.ok(!(structured.thrown instanceof ForeignApiError) && structured.thrown instanceof NodeApiError);
	assert.equal(structured.thrown.description, `The helper said this.\n\n${structured.hints[0]}`);
	const plain = await run({ ...CREATE, schemaText: legacy }, () => {
		throw new ForeignApiError('The helper said that.');
	});
	assert.equal(plain.thrown.description, `The helper said that.\n\n${plain.hints[0]}`);
});

test('Create Instance sends a Schema Format an expression resolves to yaml as YAML, with no hint', async () => {
	// The property's options are not checked when an expression sets it, so `yaml` reaches the node as written.
	const yaml = 'objects:\n  Ticket:\n    fields:\n      code: {type: str}\nrelations: {}\n';
	const { requests, added, thrown } = await run({ ...CREATE, schemaFormat: 'yaml', schemaText: yaml }, () => ({
		items: [{ id: 'inst-1' }],
	}));
	assert.equal(thrown, undefined);
	assert.deepEqual(JSON.parse(requests[0].body).instance_schema, { yml: { value: yaml } });
	assert.deepEqual(added, []);
});

test('Create Instance sends a legacy JSON Schema and a YAML schema as given, and its hint to the output pane', async () => {
	const legacy = JSON.stringify({ type: 'object', properties: { code: { type: 'string' } } });
	const asJson = await run({ ...CREATE, schemaText: legacy }, () => ({ items: [{ id: 'inst-1' }] }));
	assert.deepEqual(JSON.parse(asJson.requests[0].body).instance_schema, { json_schema: { value: legacy } });
	assert.deepEqual(asJson.added.map(({ type, location }) => ({ type, location })), [
		{ type: 'warning', location: 'outputPane' },
	]);
	const yaml = 'objects:\n  Ticket:\n    fields:\n      code: {type: str}\nrelations: {}\n';
	const asYaml = await run({ ...CREATE, schemaFormat: 'yml', schemaText: yaml }, () => ({ items: [{ id: 'inst-1' }] }));
	assert.deepEqual(JSON.parse(asYaml.requests[0].body).instance_schema, { yml: { value: yaml } });
	assert.deepEqual(asYaml.added, []);
});
