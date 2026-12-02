import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { extractJson, parseStructured, runStructured, strictify, toJsonSchema } from './json';
import { StructuredOutputError, type LlmMessage } from './types';

interface JS {
	properties: Record<string, JS>;
	items: JS;
	required?: string[];
	additionalProperties?: boolean;
	enum?: string[];
	$schema?: string;
}

describe('toJsonSchema + strictify', () => {
	const schema = z.object({
		a: z.string(),
		b: z.number().nullable(),
		items: z.array(z.object({ x: z.boolean(), y: z.string().optional() }))
	});
	it('drops $schema and makes every object strict', () => {
		const js = strictify(toJsonSchema(schema)) as JS;
		expect(js.$schema).toBeUndefined();
		expect(js.additionalProperties).toBe(false);
		expect(js.required).toEqual(['a', 'b', 'items']);
		const item = js.properties.items.items;
		expect(item.additionalProperties).toBe(false);
		expect(item.required).toEqual(['x', 'y']);
	});
	it('represents nullable as a union with null', () => {
		const js = toJsonSchema(schema) as unknown as JS;
		expect(JSON.stringify(js.properties.b)).toContain('null');
	});
});

describe('extractJson', () => {
	it('parses plain, fenced and prose-wrapped JSON', () => {
		expect(extractJson('{"a":1}')).toEqual({ a: 1 });
		expect(extractJson('```json\n{"a":2}\n```')).toEqual({ a: 2 });
		expect(extractJson('Sure! Here it is: {"a":3} Hope that helps')).toEqual({ a: 3 });
	});
	it('throws when there is no JSON', () => {
		expect(() => extractJson('nope')).toThrow();
	});
});

describe('runStructured', () => {
	const schema = z.object({ n: z.number() });
	it('returns valid output without repair', async () => {
		const call = vi.fn().mockResolvedValue('{"n":1}');
		await expect(runStructured([{ role: 'user', content: 'x' }], schema, call)).resolves.toEqual({
			n: 1
		});
		expect(call).toHaveBeenCalledTimes(1);
	});
	it('performs one repair retry with the validation error', async () => {
		const call = vi.fn().mockResolvedValueOnce('{"n":"one"}').mockResolvedValueOnce('{"n":1}');
		await expect(runStructured([{ role: 'user', content: 'x' }], schema, call)).resolves.toEqual({
			n: 1
		});
		const repairMsgs = call.mock.calls[1][0] as LlmMessage[];
		expect(repairMsgs).toHaveLength(3);
		expect(repairMsgs[1]).toMatchObject({ role: 'assistant', content: '{"n":"one"}' });
		expect((repairMsgs[2] as { content: string }).content).toMatch(/did not match/);
	});
	it('throws StructuredOutputError after a failed repair', async () => {
		const call = vi.fn().mockResolvedValue('garbage');
		await expect(
			runStructured([{ role: 'user', content: 'x' }], schema, call)
		).rejects.toBeInstanceOf(StructuredOutputError);
		expect(call).toHaveBeenCalledTimes(2);
	});
	it('parseStructured reports zod errors', () => {
		const r = parseStructured('{"n":"x"}', schema);
		expect(r.ok).toBe(false);
	});
});
