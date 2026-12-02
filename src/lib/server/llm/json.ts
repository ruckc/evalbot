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
/**
 * Every plausible JSON value in a model's text output, most likely first. Handles bare JSON, fenced
 * blocks (``` or ~~~, any info string such as json/JSON/jsonc, closed or not), several blocks, prose
 * around the JSON (including brackets in that prose), backticks inside JSON strings, and — as a last
 * resort — line and block comments plus trailing commas. Each candidate is returned once.
 */
export function extractJsonCandidates(text: string): unknown[] {
	const out: unknown[] = [];
	const seen = new Set<string>();
	const tryParse = (raw: string) => {
		const t = raw.trim();
		if (!t || seen.has(t)) return;
		seen.add(t);
		for (const attempt of [t, relaxJson(t)]) {
			try {
				out.push(JSON.parse(attempt));
				return;
			} catch {
				/* next */
			}
		}
	};
	const trimmed = text.replace(/^\uFEFF/, '').trim();
	tryParse(trimmed);
	for (const block of fencedBlocks(trimmed)) {
		tryParse(block);
		for (const span of balancedSpans(block)) tryParse(span);
	}
	for (const span of balancedSpans(trimmed)) tryParse(span);
	return out;
}

/** Backwards-compatible: the first JSON value found, or a SyntaxError. */
export function extractJson(text: string): unknown {
	const c = extractJsonCandidates(text);
	if (c.length) return c[0];
	throw new SyntaxError('No JSON object found in model output');
}

/** Contents of fenced code blocks; an unclosed final fence runs to the end of the text. */
function fencedBlocks(text: string): string[] {
	const blocks: string[] = [];
	const re = /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text))) {
		const fence = m[2];
		const bodyStart = m.index + m[0].length;
		// closing fence: same char, at least as long, on its own line
		const closeRe = new RegExp(
			`\\n[ \\t]*${fence[0] === '`' ? '`' : '~'}{${fence.length},}[ \\t]*(?=\\n|$)`,
			'g'
		);
		closeRe.lastIndex = bodyStart - 1;
		const close = closeRe.exec(text);
		const bodyEnd = close ? close.index : text.length;
		blocks.push(text.slice(bodyStart, bodyEnd));
		re.lastIndex = close ? close.index + close[0].length : text.length;
	}
	// single-line ```json {...}``` form
	const inline = /`{3,}(?:json[a-z]*)?\s*([[{][\s\S]*?[\]}])\s*`{3,}/gi;
	while ((m = inline.exec(text))) blocks.push(m[1]);
	return blocks;
}

/**
 * Top-level balanced {...} / [...] spans, scanning with string/escape awareness so braces and
 * backticks inside strings don't confuse it. Objects first, then arrays; longest first within each.
 */
function balancedSpans(text: string, max = 20): string[] {
	const spans: string[] = [];
	for (let i = 0; i < text.length && spans.length < max; i++) {
		const ch = text[i];
		if (ch !== '{' && ch !== '[') continue;
		const end = matchClose(text, i);
		if (end > i) {
			spans.push(text.slice(i, end + 1));
			i = end;
		}
	}
	return [...spans.filter((x) => x[0] === '{'), ...spans.filter((x) => x[0] === '[')].sort(
		(a, b) => (a[0] === b[0] ? b.length - a.length : 0)
	);
}

function matchClose(text: string, start: number): number {
	const stack: string[] = [];
	let inStr = false;
	for (let i = start; i < text.length; i++) {
		const c = text[i];
		if (inStr) {
			if (c === '\\') i++;
			else if (c === '"') inStr = false;
			continue;
		}
		if (c === '"') inStr = true;
		else if (c === '{') stack.push('}');
		else if (c === '[') stack.push(']');
		else if (c === '}' || c === ']') {
			if (stack.pop() !== c) return -1;
			if (!stack.length) return i;
		}
	}
	return -1;
}

/** Remove // and block comments (outside strings) and trailing commas before } or ]. */
export function relaxJson(text: string): string {
	let out = '';
	let inStr = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (inStr) {
			out += c;
			if (c === '\\' && i + 1 < text.length) out += text[++i];
			else if (c === '"') inStr = false;
			continue;
		}
		if (c === '"') {
			inStr = true;
			out += c;
		} else if (c === '/' && text[i + 1] === '/') {
			while (i < text.length && text[i] !== '\n') i++;
			out += '\n';
		} else if (c === '/' && text[i + 1] === '*') {
			const e = text.indexOf('*/', i + 2);
			i = e < 0 ? text.length : e + 1;
		} else out += c;
	}
	return out.replace(/,(\s*[}\]])/g, '$1');
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function parseStructured<T>(text: string, schema: z.ZodType<T>): ParseResult<T> {
	const values = extractJsonCandidates(text);
	if (!values.length) {
		const fenced = /`{3,}|~{3,}/.test(text) ? ' (a code fence was present)' : '';
		return { ok: false, error: `Invalid JSON: no parseable JSON found in model output${fenced}` };
	}
	// Try every JSON value found, as-is and in its common wrapped/re-keyed forms.
	for (const data of values) {
		const r = schema.safeParse(data);
		if (r.success) return { ok: true, value: r.data };
		for (const candidate of unwrapCandidates(data)) {
			const c = schema.safeParse(candidate);
			if (c.success) return { ok: true, value: c.data };
		}
	}
	const first = values[0];
	const r = schema.safeParse(first);
	const more =
		values.length > 1 ? `\n(${values.length} JSON values were found; none matched.)` : '';
	return {
		ok: false,
		error: `${r.success ? 'Unexpected' : z.prettifyError(r.error)}${describeShape(first)}${more}`
	};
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
