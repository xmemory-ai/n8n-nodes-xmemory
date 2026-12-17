import {
	NodeApiError,
	NodeConnectionTypes,
	NodeOperationError,
	type IDataObject,
	type IExecuteFunctions,
	type IHttpRequestOptions,
	type ILoadOptionsFunctions,
	type INodeExecutionData,
	type INodeListSearchResult,
	type INodeProperties,
	type INodeType,
	type INodeTypeDescription,
	type JsonObject,
} from 'n8n-workflow';

import { instanceSchemaBody, requestBody, schemaRefusal, type SchemaFormat } from './instanceSchema';
import { rejectionDetails, warningMessages } from './rejection';

type XmemoryCredentials = {
	baseUrl: string;
	token: string;
};

type XmemoryOperation = 'read' | 'write' | 'create_instance';

// xmemory wraps every endpoint response in an ApiResponse envelope:
// `{ids, items, errors, console_url}`. A successful call comes back as HTTP 2xx
// with an empty `errors` list and the operation payload in `items`; failures
// arrive as HTTP error status codes (and may also be described in `errors`).
type XmemoryApiError = {
	code?: string;
	message?: string;
	field?: string;
	resource_id?: string;
	details?: IDataObject;
};

type XmemoryApiResponse = IDataObject & {
	ids?: string[];
	items?: IDataObject[];
	errors?: XmemoryApiError[];
	warnings?: XmemoryApiError[];
	console_url?: string | null;
};

// Turn a structured xmemory error into a human-legible message. The accounts API
// reports failures as `{errors:[{code, message, details?}]}`; for the non-retryable
// billing failures (HTTP 402 QUOTA_EXCEEDED / TRIAL_ENDED) and the velocity limit
// (HTTP 429 RATE_LIMITED) we append a short hint built from `code`/`details` so the
// workflow author sees *why* the call failed instead of a bare HTTP status. We only
// clarify these errors here and deliberately add no retry logic of our own.
function formatXmemoryError(error: XmemoryApiError | undefined, operation?: XmemoryOperation): string {
	const fallback = operation ? `Xmemory ${operation} request failed` : 'Xmemory request failed';
	if (error === undefined) {
		return fallback;
	}

	const base =
		(typeof error.message === 'string' && error.message) ||
		(typeof error.code === 'string' && error.code) ||
		fallback;
	const details = error.details ?? {};

	switch (error.code) {
		case 'QUOTA_EXCEEDED': {
			const period =
				details.kind === 'monthly_quota_exceeded'
					? 'monthly'
					: details.kind === 'daily_quota_exceeded'
						? 'daily'
						: undefined;
			const retryAfter =
				typeof details.retry_after_seconds === 'number' ? details.retry_after_seconds : undefined;
			const hint = [
				'quota exceeded',
				period !== undefined ? ` — ${period} limit` : '',
				retryAfter !== undefined ? `; retry after ${retryAfter}s` : '',
			].join('');
			return `${base} (${hint})`;
		}
		case 'TRIAL_ENDED':
			return `${base} (trial ended — subscribe to continue)`;
		case 'RATE_LIMITED':
			return `${base} (rate limited — too many requests, slow down before retrying)`;
		default:
			return base;
	}
}

/**
 * `description` after the HTTP helper's own: an error from another installed copy of n8n-workflow is no
 * `NodeApiError` here, so `instanceof` misses it, but it carries its description as a string all the same.
 */
function besideHelpers(error: unknown, description: string | undefined): string | undefined {
	const own =
		typeof error === 'object' && error !== null ? (error as { description?: unknown }).description : undefined;
	if (typeof own !== 'string' || own === '') {
		return description;
	}
	return description === undefined ? own : `${own}\n\n${description}`;
}

// The HTTP helper throws on 4xx/5xx, and depending on the n8n version the parsed
// xmemory envelope can land in a few different places on the thrown error. Probe the
// known locations and return the structured errors if one carries a `code`.
function extractXmemoryErrors(error: unknown): XmemoryApiError[] | undefined {
	if (typeof error !== 'object' || error === null) {
		return undefined;
	}

	const err = error as {
		errors?: unknown;
		body?: unknown;
		error?: unknown;
		response?: { body?: unknown; data?: unknown };
		cause?: { response?: { data?: unknown } };
		context?: { data?: unknown };
	};
	const candidates: unknown[] = [
		err,
		err.context?.data,
		err.response?.body,
		err.response?.data,
		err.cause?.response?.data,
		err.error,
		err.body,
	];

	for (const candidate of candidates) {
		if (typeof candidate !== 'object' || candidate === null) {
			continue;
		}
		const errors = (candidate as XmemoryApiResponse).errors;
		if (Array.isArray(errors) && errors.length > 0 && typeof errors[0]?.code === 'string') {
			return errors;
		}
	}

	return undefined;
}

function buildCreateInstanceBody(
	ctx: IExecuteFunctions,
	itemIndex: number,
	hinted: (message: string) => void,
): IDataObject {
	const name = ctx.getNodeParameter('instanceName', itemIndex) as string;
	const schemaFormat = ctx.getNodeParameter('schemaFormat', itemIndex) as SchemaFormat;
	const schemaText = ctx.getNodeParameter('schemaText', itemIndex) as string;

	// Xmemory requires a valid XMD schema to create an instance; an empty schema is
	// rejected by the API ("Provide a valid XMD schema"). Fail early with a clear message
	// instead of forwarding an empty body that the server bounces with a 422.
	if (schemaText.trim() === '') {
		throw new NodeOperationError(
			ctx.getNode(),
			'Schema Text is required: Xmemory needs a valid XMD schema to create an instance.',
			{ itemIndex },
		);
	}

	const refusal = schemaRefusal(schemaFormat, schemaText);
	if (refusal !== undefined) {
		throw new NodeOperationError(ctx.getNode(), refusal, { itemIndex });
	}

	return {
		name,
		instance_schema: instanceSchemaBody(schemaFormat, schemaText, (message) => {
			addHint(ctx, message);
			hinted(message);
		}),
	};
}

// The refusals of a 200 envelope the node throws as NodeApiErrors, which its catch rethrows as they are.
const ENVELOPE_REFUSALS = new WeakSet<object>();

// A warning shown in the output pane, where the workflow author reads the result. An older n8n host's execution
// context has no addExecutionHints, so the hint is left out there rather than stopping a run whose request went out.
function addHint(ctx: IExecuteFunctions, message: string): void {
	if (typeof ctx.addExecutionHints === 'function') {
		ctx.addExecutionHints({ message, type: 'warning', location: 'outputPane' });
	}
}

// A failed item's description: the rejection's details when the API sent them, and the request's hints.
function errorDescription(rejection: IDataObject | undefined, hints: string[]): string | undefined {
	const parts = [...(rejection !== undefined ? [JSON.stringify(rejection, null, 2)] : []), ...hints];
	return parts.length > 0 ? parts.join('\n\n') : undefined;
}

// The item Continue On Fail emits for a failed request: its message, its rejection, and its hints.
function errorItem(message: string, rejection: IDataObject | undefined, hints: string[]): IDataObject {
	return {
		status: 'error',
		error: message,
		...(rejection !== undefined ? { rejection } : {}),
		...(hints.length > 0 ? { hints: [...hints] } : {}),
	};
}

function buildReadScope(ctx: IExecuteFunctions, itemIndex: number): IDataObject | undefined {
	const scopeObjectsParam = ctx.getNodeParameter('scopeObjects', itemIndex, {}) as IDataObject;
	const entries = (scopeObjectsParam.object as IDataObject[] | undefined) ?? [];
	if (entries.length === 0) {
		return undefined;
	}

	// Each object is serialized to the API's identity wire shape:
	// `{type, key: {key: {...}}}` (by the object's user-defined primary key).
	const objects = entries.map((entry) => {
		const type = (entry.type as string) ?? '';
		const keyFields = (entry.keyFields as IDataObject | undefined) ?? {};
		const fieldEntries = (keyFields.field as IDataObject[] | undefined) ?? [];
		const key: IDataObject = {};
		for (const field of fieldEntries) {
			key[field.name as string] = field.value;
		}
		// An object with no key fields omits `key` so the server returns the
		// documented 400 validation error.
		return Object.keys(key).length > 0 ? { type, key: { key } } : { type };
	});

	const relationsScope = ctx.getNodeParameter('relationsScope', itemIndex, 'no_relations') as string;
	return { objects, relations_scope: relationsScope };
}

function buildReadBody(ctx: IExecuteFunctions, itemIndex: number): IDataObject {
	const query = ctx.getNodeParameter('query', itemIndex) as string;
	const mode = ctx.getNodeParameter('mode', itemIndex) as string;
	const traceId = ctx.getNodeParameter('traceId', itemIndex) as string;

	const body: IDataObject = { query, mode };

	const scope = buildReadScope(ctx, itemIndex);
	if (scope !== undefined) {
		body.scope = scope;
	}

	if (traceId.trim() !== '') {
		body.trace_id = traceId;
	}

	return body;
}

// Each optional Write field the text is read by, and its key in the write request; sent only when filled in.
const WRITE_READING_OPTIONS: ReadonlyArray<[parameter: string, key: string]> = [
	['locale', 'locale'],
	['timeZone', 'timezone'],
	['referenceDate', 'reference_date'],
];

function buildWriteBody(ctx: IExecuteFunctions, itemIndex: number): IDataObject {
	const text = ctx.getNodeParameter('text', itemIndex) as string;
	const traceId = ctx.getNodeParameter('traceId', itemIndex) as string;

	const body: IDataObject = {
		text,
	};

	if (traceId.trim() !== '') {
		body.trace_id = traceId;
	}

	for (const [parameter, key] of WRITE_READING_OPTIONS) {
		const raw = ctx.getNodeParameter(parameter, itemIndex, '');
		const value =
			parameter === 'referenceDate' ? referenceDay(ctx, raw, itemIndex) : readingText(ctx, parameter, raw, itemIndex);
		if (value !== '') {
			body[key] = value;
		}
	}

	return body;
}

// The name and an example of the Locale and Time Zone fields, for the error a value of another type gets.
const READING_TEXT_FIELDS: Readonly<Record<string, [label: string, example: string]>> = {
	locale: ['Locale', 'en-GB'],
	timeZone: ['Time Zone', 'Europe/Paris'],
};

// A Locale or Time Zone is sent as the text it is, trimmed; empty, or an expression that resolves to nothing (an item
// without the field), it sends nothing, never "null" or "undefined". Any other value, such as a list a lookup gives,
// stops the item, so it is never sent as some other text or left out.
function readingText(ctx: IExecuteFunctions, parameter: string, raw: unknown, itemIndex: number): string {
	if (raw == null) {
		return '';
	}
	if (typeof raw === 'string') {
		return raw.trim();
	}
	const [label, example] = READING_TEXT_FIELDS[parameter];
	throw new NodeOperationError(
		ctx.getNode(),
		`${label} must be text, such as ${example}, not ${described(raw, 'an object')}. Leave it empty to send none.`,
		{ itemIndex },
	);
}

function described(raw: unknown, object: string): string {
	if (Array.isArray(raw)) {
		return 'a list';
	}
	return typeof raw === 'object' ? object : `the ${typeof raw} ${String(raw)}`;
}

const REFERENCE_DAY = /^\d{4}-\d{2}-\d{2}$/;

// A Reference Date is sent only as a day written YYYY-MM-DD, as given (the API checks it is a real day); a field left
// empty sends nothing, and the write is dated by the day it arrives. Any other value stops the item: an expression that
// gives no day, as one reading a missing field or a date it cannot read does, because the write would otherwise be
// dated by the day it arrives without a word; a date object, such as `{{ $now }}` gives, because the node cannot be
// sure which day an instant falls on under xmemory's time-zone rules; and a number or a list because it is no day.
function referenceDay(ctx: IExecuteFunctions, raw: unknown, itemIndex: number): string {
	const day = raw == null ? '' : typeof raw === 'string' ? raw.trim() : undefined;
	if (day !== undefined && REFERENCE_DAY.test(day)) {
		return day;
	}
	if (day === '') {
		if (!isExpression(ctx.getNode().parameters.referenceDate)) {
			return day;
		}
		throw new NodeOperationError(
			ctx.getNode(),
			"Reference Date's expression gave no day for this item. Make it give a day written YYYY-MM-DD, such as 2026-03-04, or leave the field empty to date the write by the day it arrives.",
			{ itemIndex },
		);
	}
	const given = day !== undefined ? JSON.stringify(day) : described(raw, 'a date or other object');
	throw new NodeOperationError(
		ctx.getNode(),
		`Reference Date must be a day written YYYY-MM-DD, such as 2026-03-04 or {{ $now.toISODate() }}, not ${given}. Leave it empty to date the write by the day it arrives.`,
		{ itemIndex },
	);
}

// n8n keeps a field set by an expression as its text with a leading "=", as in "={{ $now.toISODate() }}". A field
// switched to Expression and left blank is kept as "=" alone (or with spaces): it is empty, not an expression.
function isExpression(value: unknown): boolean {
	return typeof value === 'string' && value.startsWith('=') && value.slice(1).trim() !== '';
}

const operationProperty: INodeProperties = {
	displayName: 'Operation',
	name: 'operation',
	type: 'options',
	noDataExpression: true,
	options: [
		{
			name: 'Read',
			value: 'read',
			description: 'Query memory from an instance',
			action: 'Read from instance',
		},
		{
			name: 'Write',
			value: 'write',
			description: 'Write text into an instance',
			action: 'Write to instance',
		},
		{
			name: 'Create Instance',
			value: 'create_instance',
			description: 'Create a new Xmemory instance from schema',
			action: 'Create instance',
		},
	],
	default: 'read',
};

const instanceIdProperty: INodeProperties = {
	displayName: 'Instance ID',
	name: 'instanceId',
	type: 'string',
	default: '',
	required: true,
	description: 'ID of the Xmemory instance',
};

const readFields: INodeProperties[] = [
	{
		...instanceIdProperty,
		displayOptions: {
			show: {
				operation: ['read'],
			},
		},
	},
	{
		displayName: 'Query',
		name: 'query',
		type: 'string',
		typeOptions: {
			rows: 3,
		},
		default: '',
		required: true,
		description: 'Natural language query for the memory reader',
		displayOptions: {
			show: {
				operation: ['read'],
			},
		},
	},
	{
		displayName: 'Mode',
		name: 'mode',
		type: 'options',
		default: 'single-answer',
		description: 'Reader response mode',
		options: [
			{
				name: 'Single Answer',
				value: 'single-answer',
			},
			{
				name: 'Raw Tables',
				value: 'raw-tables',
			},
			{
				name: 'XResponse',
				value: 'xresponse',
			},
		],
		displayOptions: {
			show: {
				operation: ['read'],
			},
		},
	},
	{
		displayName: 'Scope Objects',
		name: 'scopeObjects',
		type: 'fixedCollection',
		typeOptions: {
			multipleValues: true,
		},
		default: {},
		description:
			'Restrict the read to these concrete objects. Leave empty for an unscoped read over the whole instance.',
		displayOptions: {
			show: {
				operation: ['read'],
			},
		},
		options: [
			{
				name: 'object',
				displayName: 'Object',
				values: [
					{
						displayName: 'Type',
						name: 'type',
						type: 'string',
						default: '',
						required: true,
						description: 'Object type: PascalCase class name or snake_case table name',
					},
					{
						displayName: 'Key Fields',
						name: 'keyFields',
						type: 'fixedCollection',
						typeOptions: {
							multipleValues: true,
						},
						default: {},
						required: true,
						description:
							'Identify the object by its user-defined primary key (one entry per PK field)',
						options: [
							{
								name: 'field',
								displayName: 'Field',
								values: [
									{
										displayName: 'Name',
										name: 'name',
										type: 'string',
										default: '',
									},
									{
										displayName: 'Value',
										name: 'value',
										type: 'string',
										default: '',
									},
								],
							},
						],
					},
				],
			},
		],
	},
	{
		displayName: 'Relations Scope',
		name: 'relationsScope',
		type: 'options',
		default: 'no_relations',
		options: [
			{
				name: 'No Relations',
				value: 'no_relations',
				description: 'Expose the in-scope objects only',
			},
			{
				name: 'All Relations',
				value: 'all_relations',
				description: 'Also expose the relations among the in-scope objects',
			},
		],
		description: 'Which relations a scoped read may traverse (only used when Scope Objects are set)',
		displayOptions: {
			show: {
				operation: ['read'],
			},
		},
	},
	{
		displayName: 'Trace ID',
		name: 'traceId',
		type: 'string',
		default: '',
		description: 'Optional trace ID for request tracing',
		displayOptions: {
			show: {
				operation: ['read'],
			},
		},
	},
];

const writeFields: INodeProperties[] = [
	{
		...instanceIdProperty,
		displayOptions: {
			show: {
				operation: ['write'],
			},
		},
	},
	{
		displayName: 'Text',
		name: 'text',
		type: 'string',
		typeOptions: {
			rows: 5,
		},
		default: '',
		required: true,
		description:
			'Text content to extract and write into memory. If you run your own xmemory API, use a release from 30 November 2026 or later.',
		displayOptions: {
			show: {
				operation: ['write'],
			},
		},
	},
	// Kept, never shown and never read, so a write saved with it keeps its saved value; n8n would drop it otherwise.
	{
		displayName: 'Extraction Logic',
		name: 'extractionLogic',
		type: 'hidden',
		default: '',
		displayOptions: {
			show: {
				operation: ['write'],
			},
		},
	},
	{
		displayName: 'Locale',
		name: 'locale',
		type: 'string',
		default: '',
		placeholder: 'e.g. en-GB',
		description:
			'The locale the text was written in, one of the tags xmemory takes, in any case: de-DE, en-AU, en-CA, en-GB, en-US, es-ES, fr-FR, it-IT, ja-JP, nl-NL, pt-BR, pt-PT or zh-CN. Any other tag, such as en-NZ, or a bare language such as en, is refused. The schema decides how the text is read: a field\'s format first, then a date order its description writes (DD/MM/YYYY), then the schema\'s locale. The Locale fills in only what they leave open, in fields whose schema declares a format: an all-digit date\'s order (03/04/2026), the decimal mark and a phone number written without its country. So a field whose description writes DD/MM/YYYY reads 03/04/2026 as 3 April under en-US. An expression must give text; a list or other value stops the item with an error. Values already stored are never reread.',
		displayOptions: {
			show: {
				operation: ['write'],
			},
		},
	},
	{
		displayName: 'Time Zone',
		name: 'timeZone',
		type: 'string',
		default: '',
		placeholder: 'e.g. Europe/Paris',
		description:
			"The time zone the text's times are in, an IANA name such as Europe/Paris. In fields whose schema declares a date-and-time or time format, times the text gives without a zone take it when the field and the schema give none. A write with no Reference Date is dated by the day it arrives in this zone. An expression must give text; a list or other value stops the item with an error. Values already stored are never reread.",
		displayOptions: {
			show: {
				operation: ['write'],
			},
		},
	},
	{
		displayName: 'Reference Date',
		name: 'referenceDate',
		type: 'string',
		default: '',
		placeholder: 'e.g. 2026-03-04',
		description:
			'The date the text was written, YYYY-MM-DD. A date the text gives without a year, or counts from when it was written ("tomorrow", "next week"), is resolved from it, unless the text states its own date. An expression gives it as text, such as {{ $now.toISODate() }} (today in the workflow\'s time zone). An expression that gives no day for an item, as one reading a missing field or a date it cannot read does, stops that item with an error, and so does a date object, a number or a list, since it takes a day written as text. Left empty, it is the day the write arrives, in the Time Zone when one is given, else in UTC.',
		displayOptions: {
			show: {
				operation: ['write'],
			},
		},
	},
	{
		displayName: 'Trace ID',
		name: 'traceId',
		type: 'string',
		default: '',
		description: 'Optional trace ID for request tracing',
		displayOptions: {
			show: {
				operation: ['write'],
			},
		},
	},
];

const createInstanceFields: INodeProperties[] = [
	{
		displayName: 'Cluster',
		name: 'clusterId',
		type: 'resourceLocator',
		default: { mode: 'list', value: '' },
		required: true,
		description: 'Cluster to create the instance in. Pick from the list (shows cluster names) or paste a cluster ID.',
		displayOptions: {
			show: {
				operation: ['create_instance'],
			},
		},
		modes: [
			{
				displayName: 'From List',
				name: 'list',
				type: 'list',
				typeOptions: {
					searchListMethod: 'searchClusters',
					searchable: false,
				},
			},
			{
				displayName: 'By ID',
				name: 'id',
				type: 'string',
				placeholder: 'e.g. 123e4567-e89b-12d3-a456-426614174000',
				validation: [
					{
						type: 'regex',
						properties: {
							regex: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
							errorMessage: 'Enter a valid cluster ID (UUID)',
						},
					},
				],
			},
		],
	},
	{
		displayName: 'Instance Name',
		name: 'instanceName',
		type: 'string',
		default: '',
		required: true,
		description: 'Name for the new Xmemory instance',
		displayOptions: {
			show: {
				operation: ['create_instance'],
			},
		},
	},
	{
		displayName: 'Schema Format',
		name: 'schemaFormat',
		type: 'options',
		default: 'yml',
		description:
			'The format the XMD schema is written in. JSON Schema input under JSON is deprecated and shows a warning.',
		options: [
			{
				name: 'YAML',
				value: 'yml',
			},
			{
				name: 'JSON',
				value: 'json',
				description: 'XMD written as JSON',
			},
		],
		displayOptions: {
			show: {
				operation: ['create_instance'],
			},
		},
	},
	{
		displayName: 'Schema Text',
		name: 'schemaText',
		type: 'string',
		typeOptions: {
			rows: 10,
		},
		default: '',
		required: true,
		description:
			'XMD schema in the selected format. Set a primary_key on every object.',
		displayOptions: {
			show: {
				operation: ['create_instance'],
			},
		},
	},
];

export class Xmemory implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Xmemory',
		name: 'xmemory',
		icon: 'file:xmemory-favicon.svg',
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"]}}',
		description: 'Memory operations via Xmemory API',
		defaults: {
			name: 'Xmemory',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		credentials: [
			{
				name: 'xmemoryApi',
				required: true,
			},
		],
		properties: [operationProperty, ...readFields, ...writeFields, ...createInstanceFields],
	};

	methods = {
		listSearch: {
			// Backs the cluster resourceLocator "From List" mode: shows each cluster's name
			// to the user while the selected value is the cluster id used in the request URL.
			async searchClusters(this: ILoadOptionsFunctions): Promise<INodeListSearchResult> {
				const credentials = (await this.getCredentials('xmemoryApi')) as XmemoryCredentials;
				const baseUrl = credentials.baseUrl.replace(/\/$/, '');

				const response = (await this.helpers.httpRequestWithAuthentication.call(
					this,
					'xmemoryApi',
					{ method: 'GET', url: `${baseUrl}/clusters`, json: true },
				)) as { items?: Array<{ id: string; name?: string }> };

				return {
					results: (response.items ?? []).map((cluster) => ({
						name: cluster.name || cluster.id,
						value: cluster.id,
					})),
				};
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
			// Hoisted so the catch block can name the operation when formatting errors.
			let operation: XmemoryOperation | undefined;
			// The request's hints, which n8n shows only when the node succeeds: an error carries them too.
			const hints: string[] = [];
			try {
				operation = this.getNodeParameter('operation', itemIndex) as XmemoryOperation;
				const credentials = (await this.getCredentials('xmemoryApi')) as XmemoryCredentials;

				const baseUrl = credentials.baseUrl.replace(/\/$/, '');
				let endpoint: string;
				let body: IDataObject;
				// Create Instance's body goes as JSON text of its own (`requestBody`), so XMD written as JSON keeps
				// each number's token.
				let asText = false;

				if (operation === 'write') {
					const instanceId = this.getNodeParameter('instanceId', itemIndex) as string;
					endpoint = `/instances/${instanceId}/write`;
					body = buildWriteBody(this, itemIndex);
				} else if (operation === 'read') {
					const instanceId = this.getNodeParameter('instanceId', itemIndex) as string;
					endpoint = `/instances/${instanceId}/read`;
					body = buildReadBody(this, itemIndex);
				} else {
					// clusterId is a resourceLocator; extractValue resolves both modes
					// ("From List" and "By ID") down to the cluster id string.
					const clusterId = this.getNodeParameter('clusterId', itemIndex, '', {
						extractValue: true,
					}) as string;
					// Guard against an empty id: without this the request would be sent to
					// `/clusters//instances`, which the API answers with a confusing 404.
					if (clusterId.trim() === '') {
						throw new NodeOperationError(
							this.getNode(),
							'No cluster selected. Choose a cluster from the list or provide a cluster ID.',
							{ itemIndex },
						);
					}
					endpoint = `/clusters/${clusterId}/instances`;
					body = buildCreateInstanceBody(this, itemIndex, (message) => hints.push(message));
					asText = true;
				}

				const requestOptions: IHttpRequestOptions = asText
					? {
							method: 'POST',
							url: `${baseUrl}${endpoint}`,
							body: requestBody(body),
							headers: { 'Content-Type': 'application/json' },
							json: true,
						}
					: {
							method: 'POST',
							url: `${baseUrl}${endpoint}`,
							body,
							json: true,
						};

				const response = (await this.helpers.httpRequestWithAuthentication.call(
					this,
					'xmemoryApi',
					requestOptions,
				)) as XmemoryApiResponse;

				// Surface any problem reported inside the envelope. HTTP error statuses are
				// already thrown by httpRequestWithAuthentication and handled in the catch
				// below; this covers an envelope that carries `errors` alongside a 2xx status.
				const errors = response.errors ?? [];
				if (errors.length > 0) {
					const rejection = rejectionDetails(errors[0]);
					const message = formatXmemoryError(errors[0], operation);
					if (this.continueOnFail()) {
						returnData.push({
							json: errorItem(message, rejection, hints),
							pairedItem: { item: itemIndex },
						});
						continue;
					}
					// An upstream refusal, so a NodeApiError, which the catch below rethrows as it is.
					const refused = new NodeApiError(this.getNode(), errors[0] as unknown as JsonObject, {
						itemIndex,
						message,
						description: errorDescription(rejection, hints),
						httpCode: '200',
					});
					ENVELOPE_REFUSALS.add(refused);
					throw refused;
				}

				// A write the API stored can come back with warnings; each is shown to the workflow
				// author.
				for (const message of warningMessages(response.warnings)) {
					addHint(this, message);
				}

				// Unwrap the envelope so downstream nodes receive the operation payload
				// (ReadResponse / WriteResponse / InstanceResponse) directly. read, write
				// and create_instance each return exactly one item; fall back to the whole
				// envelope if `items` is unexpectedly empty so nothing is dropped silently.
				const payloadItems = response.items ?? [];
				if (payloadItems.length === 0) {
					returnData.push({ json: response, pairedItem: { item: itemIndex } });
				} else {
					for (const item of payloadItems) {
						// The deep-link `console_url` lives on the envelope; fold it into any
						// item that doesn't already carry one (e.g. create_instance).
						const json: IDataObject =
							item.console_url == null && response.console_url != null
								? { ...item, console_url: response.console_url }
								: item;
						returnData.push({ json, pairedItem: { item: itemIndex } });
					}
				}
			} catch (error) {
				// The constructor returns a NodeApiError argument unchanged, so this rethrows the refusal as it is.
				if (error instanceof NodeApiError && ENVELOPE_REFUSALS.has(error)) {
					throw new NodeApiError(this.getNode(), error as unknown as JsonObject);
				}
				// Prefer the legible, structured xmemory message when the failure carries one.
				const structuredErrors = extractXmemoryErrors(error);
				const message =
					structuredErrors !== undefined
						? formatXmemoryError(structuredErrors[0], operation)
						: (error as Error).message;
				// A rejected write's error may carry `details.rejection`.
				const rejection = rejectionDetails(structuredErrors?.[0]);

				if (this.continueOnFail()) {
					returnData.push({ json: errorItem(message, rejection, hints), pairedItem: { item: itemIndex } });
					continue;
				}

				// The constructor returns a NodeOperationError argument unchanged, so this
				// rethrows the original error as-is.
				if (error instanceof NodeOperationError) {
					// codex-check: allow-node-operation-error
					throw new NodeOperationError(this.getNode(), error);
				}

				// When the upstream HTTP error carries a structured xmemory envelope (e.g. a 402
				// QUOTA_EXCEEDED / TRIAL_ENDED, or a 429 RATE_LIMITED), surface the legible message
				// instead of the bare HTTP error while keeping the HTTP status/body via NodeApiError.
				// These are non-retryable by contract; we only clarify them and add no retry logic.
				if (structuredErrors !== undefined) {
					const description = errorDescription(rejection, hints);
					// The HTTP helper's own NodeApiError comes back unchanged from the constructor, so the
					// legible message and the rejection are set on it before it is rethrown.
					if (error instanceof NodeApiError) {
						error.message = message;
						// Beside the HTTP helper's own description, as on the path below.
						if (description !== undefined) {
							error.description = error.description ? `${error.description}\n\n${description}` : description;
						}
						error.context.itemIndex = itemIndex;
						throw new NodeApiError(this.getNode(), error as unknown as JsonObject);
					}
					throw new NodeApiError(this.getNode(), error as JsonObject, {
						itemIndex,
						message,
						description: besideHelpers(error, description),
					});
				}

				// Any other failure keeps the request's hints in its description, after the HTTP helper's own.
				const hinted = errorDescription(undefined, hints);
				if (error instanceof NodeApiError) {
					if (hinted !== undefined) {
						error.description = error.description ? `${error.description}\n\n${hinted}` : hinted;
					}
					error.context.itemIndex = itemIndex;
					throw new NodeApiError(this.getNode(), error as unknown as JsonObject);
				}
				throw new NodeApiError(this.getNode(), error as JsonObject, {
					itemIndex,
					...(hinted !== undefined ? { description: besideHelpers(error, hinted) } : {}),
				});
			}
		}

		return [returnData];
	}
}