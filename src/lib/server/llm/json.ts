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
	return { ok: false, error: z.prettifyError(r.error) };
}

/** Instruction appended to prompts for providers/paths without native schema enforcement. */
export function schemaInstruction(schemaName: string, jsonSchema: unknown): string {
	return (
		`Respond with a single JSON object named "${schemaName}" that conforms exactly to this JSON Schema. ` +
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
