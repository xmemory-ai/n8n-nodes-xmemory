import type { IDataObject } from 'n8n-workflow';

export type SchemaFormat = 'json' | 'yml';

export const JSON_SCHEMA_DEPRECATION =
	'JSON Schema input is deprecated: send an XMD schema (Schema Format: YAML) instead.';

// The root keys an XMD schema has, and the API's XMD model takes no other: a document with any other root key, a JSON
// Schema's keywords among them, is no XMD schema.
const XMD_ROOT_KEYS = new Set(['xmd_version', 'title', 'description', 'objects', 'relations']);

function isPlainObject(value: unknown): value is IDataObject {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(value: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(value, key);
}

// `objects` shaped as XMD's object types: a mapping of mappings, at least one with `fields`. One is
// enough, so a schema with an object missing its `fields` reaches XMD's own error for that object.
function isXmdObjects(objects: unknown): boolean {
	if (!isPlainObject(objects)) {
		return false;
	}
	const types = Object.values(objects);
	return types.every(isPlainObject) && types.some((type) => hasOwn(type as object, 'fields'));
}

// XMD written as JSON: the text parses as a JSON object whose every key is one an XMD schema has, with an own
// `xmd_version` key, `objects` shaped as XMD's object types, or both `objects` and `relations` as maps, every value of
// `objects` a map. It is returned parsed, which routes it and finds its source text; `requestBody` sends that text,
// which keeps each number's own token.
export function xmdWrittenAsJson(text: string): IDataObject | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isPlainObject(parsed)) {
		return undefined;
	}
	const document = parsed;
	if (!Object.keys(document).every((key) => XMD_ROOT_KEYS.has(key))) {
		return undefined;
	}
	const objects = hasOwn(document, 'objects') ? document.objects : undefined;
	const relations = hasOwn(document, 'relations') ? document.relations : undefined;
	// An empty schema is XMD too, by both its maps: `objects` alone, empty, can be a JSON Schema's annotation.
	const maps = isPlainObject(objects) && isPlainObject(relations) && Object.values(objects).every(isPlainObject);
	return hasOwn(document, 'xmd_version') || isXmdObjects(objects) || maps ? document : undefined;
}

// A lone UTF-16 surrogate: in Unicode mode a surrogate pair is one code point outside the class.
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

// `text` with each lone UTF-16 code unit written as its JSON escape. The text's strings hold none (`schemaRefusal`
// refused them), so a lone unit here is the literal half of a pair whose other half the text escapes; a request's
// UTF-8 would turn that half into U+FFFD, and its escape keeps the pair. Valid JSON holds one only inside a string, so
// no number token changes.
function escapeLoneUnits(text: string): string {
	return text.replace(/[\uD800-\uDFFF]/gu, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

// Why XMD written as JSON with a lone surrogate is refused before any request: xmemory cannot take one.
export const LONE_SURROGATE_REFUSAL =
	'The schema holds an unpaired UTF-16 surrogate in a name or a string, which xmemory cannot take, so nothing was ' +
	'sent. Remove it, or write the whole character.';

// A JSON string token: valid JSON writes `"` and `\\` inside a string only escaped.
const STRING_TOKEN = /"(?:[^"\\]|\\.)*"/gu;

// Whether valid JSON `text` holds a lone surrogate in a name or a string as the text writes it, escaped or as the
// character. Each string token is decoded on its own, so a member whose name a later duplicate hides from the parsed
// value is checked too, since the text is what is sent; a pair written half escaped and half as the character decodes
// whole.
export function holdsLoneSurrogate(text: string): boolean {
	for (const token of text.match(STRING_TOKEN) ?? []) {
		if (LONE_SURROGATE.test(JSON.parse(token) as string)) {
			return true;
		}
	}
	return false;
}

// Why Create Instance refuses `text` before any request, or `undefined`: XMD written as JSON holding a lone surrogate.
export function schemaRefusal(format: SchemaFormat, text: string): string | undefined {
	if (format !== 'json') {
		return undefined;
	}
	const xmd = xmdWrittenAsJson(text);
	return xmd !== undefined && holdsLoneSurrogate(text) ? LONE_SURROGATE_REFUSAL : undefined;
}

// The text each object parsed from XMD written as JSON was read from, so that a request can carry the text itself
// (`requestBody`).
const SOURCE_TEXT = new WeakMap<object, string>();

// `body` as the JSON a request sends. When its `instance_schema` carries XMD written as JSON, that schema's own text is
// written at `instance_schema`'s place, after the body's other fields, so that every number reaches the API by its own
// token (`1.0` stays a float and an integer past 2^53 stays exact, which JavaScript's own numbers would not keep), and
// no other field can take its place. Any other body is `JSON.stringify`'s.
export function requestBody(body: IDataObject): string {
	const schema = hasOwn(body, 'instance_schema') ? body.instance_schema : undefined;
	const yml = isPlainObject(schema) && hasOwn(schema, 'yml') ? schema.yml : undefined;
	const value = isPlainObject(yml) && hasOwn(yml, 'value') ? yml.value : undefined;
	const source = isPlainObject(value) ? SOURCE_TEXT.get(value) : undefined;
	if (source === undefined) {
		return JSON.stringify(body);
	}
	const rest: IDataObject = { ...body };
	delete rest.instance_schema;
	const written = `{"yml":{"value":${escapeLoneUnits(source.trim())}}}`;
	const head = JSON.stringify(rest);
	return head === '{}' ? `{"instance_schema":${written}}` : `${head.slice(0, -1)},"instance_schema":${written}}`;
}

// The `instance_schema` body for a new instance. Any format but JSON goes as `yml` text, as before, a format an
// expression resolves to `yaml` included. Under the JSON format, XMD written as JSON goes as `yml` too: the parsed
// object stands for its source text, which `requestBody` splices into the request, so every value reaches the schema
// as JSON gave it, each number by its own token; any other text (a JSON Schema, or text that does not parse) keeps the
// `json_schema` route as before, and `warn` is called once with the deprecation notice for the workflow author.
export function instanceSchemaBody(
	format: SchemaFormat,
	text: string,
	warn: (message: string) => void,
): IDataObject {
	if (format !== 'json') {
		return { yml: { value: text } };
	}
	const xmd = xmdWrittenAsJson(text);
	if (xmd !== undefined) {
		SOURCE_TEXT.set(xmd, text);
		return { yml: { value: xmd } };
	}
	warn(JSON_SCHEMA_DEPRECATION);
	return { json_schema: { value: text } };
}
