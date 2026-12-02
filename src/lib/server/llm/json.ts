import { z } from 'zod';
import { StructuredOutputError, type LlmMessage } from './types';
import { excerpt, markAttempt, noteAttemptError } from './capture';

type Json = Record<string, unknown>;

/** zod → JSON Schema (draft 2020-12) without the `$schema` marker. */
export function toJsonSchema(schema: z.ZodType): Json {
	const js = z.toJSONSchema(schema, { unrepresentable: 'any', reused: 'inline' }) as Json;
	delete js.$schema;
	return js;
}

/**
 * Make a JSON schema compatible with OpenAI strict mode: every object lists all of its
 * properties as required and sets additionalProperties:false. (Design zod schemas with
 * `.nullable()` instead of `.optional()` so this stays semantically correct.)
 */
export function strictify(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(strictify);
	if (!schema || typeof schema !== 'object') return schema;
	const out: Json = {};
	for (const [k, v] of Object.entries(schema as Json)) {
		if (k === '$schema') continue;
		out[k] =
			k === 'properties' && v && typeof v === 'object'
				? Object.fromEntries(Object.entries(v as Json).map(([pk, pv]) => [pk, strictify(pv)]))
				: strictify(v);
	}
	if (out.type === 'object' || (out.properties && typeof out.properties === 'object')) {
		const props = (out.properties as Json | undefined) ?? {};
		out.properties = props;
		out.required = Object.keys(props);
		out.additionalProperties = false;
	}
	return out;
}

/** Pull a JSON value out of model text: strips ``` fences and leading/trailing prose. */
export function extractJson(text: string): unknown {
	const trimmed = text.trim();
	try {
		return JSON.parse(trimmed);
	} catch {
		/* fall through */
	}
	const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fence) {
		try {
			return JSON.parse(fence[1].trim());
		} catch {
			/* fall through */
		}
	}
	const start = trimmed.search(/[[{]/);
	if (start >= 0) {
		const open = trimmed[start];
		const close = open === '{' ? '}' : ']';
		const end = trimmed.lastIndexOf(close);
		if (end > start) return JSON.parse(trimmed.slice(start, end + 1));
	}
	throw new SyntaxError('No JSON object found in model output');
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function parseStructured<T>(text: string, schema: z.ZodType<T>): ParseResult<T> {
	let data: unknown;
	try {
		data = extractJson(text);
	} catch (e) {
		return { ok: false, error: `Invalid JSON: ${(e as Error).message}` };
	}
	const r = schema.safeParse(data);
	if (r.success) return { ok: true, value: r.data };
	// Models often return the right object wrapped or keyed differently; try those readings before failing.
	for (const candidate of unwrapCandidates(data)) {
		const c = schema.safeParse(candidate);
		if (c.success) return { ok: true, value: c.data };
	}
	return { ok: false, error: `${z.prettifyError(r.error)}${describeShape(data)}` };
}

const WRAPPER_KEYS = [
	'result',
	'results',
	'response',
	'output',
	'data',
	'answer',
	'json',
	'content',
	'arguments',
	'parameters',
	'properties',
	'value'
];

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v);

/** camelCase / snake_case / kebab / case-insensitive key normalization: "Measure_Results" → "measureresults". */
const keyNorm = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, '');

function normalizeKeys(o: Record<string, unknown>, depth = 0): Record<string, unknown> {
	// Only the key *style* changes (case/separators); expected keys are matched by the schema afterwards.
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(o)) {
		const camel = k
			.replace(/[-_\s]+(.)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : ''))
			.replace(/^[A-Z]/, (c) => c.toLowerCase());
		out[camel] =
			depth < 4 && isPlainObject(v)
				? normalizeKeys(v, depth + 1)
				: depth < 4 && Array.isArray(v)
					? (v as unknown[]).map((x): unknown =>
							isPlainObject(x) ? normalizeKeys(x, depth + 1) : x
						)
					: v;
	}
	return out;
}

/**
 * Alternative readings of a structured response, most likely first:
 * - `{"grade": {...}}` / `{"result": {...}}` — the object wrapped under its schema name or a generic key
 * - `{"properties": {...}}` — the schema's structure echoed with values filled in
 * - `[{...}]` — the object inside a one-element array
 * - keys in snake_case / PascalCase instead of camelCase
 */
export function* unwrapCandidates(data: unknown, depth = 0): Generator<unknown> {
	if (depth > 2) return;
	if (Array.isArray(data)) {
		if (data.length === 1) {
			yield data[0];
			yield* unwrapCandidates(data[0], depth + 1);
		}
		return;
	}
	if (!isPlainObject(data)) return;
	yield normalizeKeys(data);
	const entries = Object.entries(data);
	const inner: unknown[] = [];
	if (entries.length === 1) inner.push(entries[0][1]);
	for (const [k, v] of entries)
		if (WRAPPER_KEYS.includes(keyNorm(k)) && !inner.includes(v)) inner.push(v);
	for (const v of inner) {
		if (typeof v === 'string') {
			// JSON encoded as a string inside the wrapper
			try {
				const parsed: unknown = JSON.parse(v);
				yield parsed;
				yield* unwrapCandidates(parsed, depth + 1);
			} catch {
				/* not JSON */
			}
			continue;
		}
		yield v;
		if (isPlainObject(v)) yield normalizeKeys(v);
		yield* unwrapCandidates(v, depth + 1);
	}
}

/** Short description of what the model actually returned, appended to validation errors. */
function describeShape(data: unknown): string {
	if (Array.isArray(data))
		return `\n(Model returned a JSON array of ${data.length} item(s) at the top level.)`;
	if (isPlainObject(data)) {
		const keys = Object.keys(data).slice(0, 12);
		return `\n(Model returned a JSON object with top-level keys: ${keys.map((k) => JSON.stringify(k)).join(', ') || 'none'}.)`;
	}
	return `\n(Model returned a JSON ${data === null ? 'null' : typeof data} at the top level.)`;
}

/** Instruction appended to prompts for providers/paths without native schema enforcement. */
export function schemaInstruction(schemaName: string, jsonSchema: unknown): string {
	return (
		`Respond with one JSON object that conforms exactly to the following JSON Schema (${schemaName}). ` +
		`Its top-level keys must be exactly the schema's properties — do not wrap it in another object ` +
		`(no {"${schemaName}": …} or {"result": …}) and do not repeat the schema itself. ` +
		`Output only the JSON — no markdown fences, no commentary.\n\n` +
		JSON.stringify(jsonSchema)
	);
}

/**
 * Shared parse → validate → one repair retry loop. `call` performs one provider request for the
 * given messages and returns the raw text the model produced.
 */
export async function runStructured<T>(
	messages: LlmMessage[],
	schema: z.ZodType<T>,
	call: (messages: LlmMessage[]) => Promise<string>
): Promise<T> {
	const first = await call(messages);
	const r1 = parseStructured(first, schema);
	if (r1.ok) return r1.value;
	noteAttemptError(`${r1.error}\n\nModel output (first 2 KB):\n${excerpt(first)}`);
	markAttempt('repair');
	const repair: LlmMessage[] = [
		...messages,
		{ role: 'assistant', content: first || '(empty response)' },
		{
			role: 'user',
			content:
				`Your previous response did not match the required JSON schema:\n${r1.error}\n\n` +
				`Return the corrected, complete JSON object only. Keep every field's type exactly as the schema ` +
				`says: an array of objects stays an array of objects (e.g. [{"score": 0, "description": "…"}], ` +
				`not ["0: …"]), numbers stay numbers, and no field may be omitted.`
		}
	];
	const second = await call(repair);
	const r2 = parseStructured(second, schema);
	if (r2.ok) return r2.value;
	noteAttemptError(`${r2.error}\n\nModel output (first 2 KB):\n${excerpt(second)}`);
	throw new StructuredOutputError(
		`Structured output failed validation after repair: ${r2.error}\n\n` +
			`Model output (first 2 KB):\n${excerpt(second)}\n\n` +
			`First attempt: ${r1.error}`,
		second
	);
}
