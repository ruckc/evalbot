import { describe, expect, it } from 'vitest';
import { parseStructured, schemaInstruction } from './json';
import { measureGradeSchema } from '../engine/schemas';
import type { Criterion } from '#lib/types';

const schema = measureGradeSchema({ measures: [{ id: 'm1' }] } as unknown as Criterion);
const grade = {
	measures: [{ measureId: 'm1', evidence: [], rationale: 'r', value: 1 }],
	confidence: 0.8,
	summary: 's'
};
const ok = (v: unknown) => parseStructured(JSON.stringify(v), schema);

describe('structured output unwrapping', () => {
	it('accepts the canonical object', () => {
		expect(ok(grade).ok).toBe(true);
	});
	it.each([
		['wrapped under the schema name', { grade }],
		['wrapped under result', { result: grade }],
		['wrapped under response with siblings', { response: grade, note: 'x' }],
		['schema echo with properties', { type: 'object', properties: grade }],
		['one-element array', [grade]],
		['JSON string inside a wrapper', { output: JSON.stringify(grade) }],
		[
			'snake_case / PascalCase keys',
			{
				Measures: [{ measure_id: 'm1', Evidence: [], Rationale: 'r', Value: 1 }],
				Confidence: 0.8,
				Summary: 's'
			}
		],
		['double wrapped', { data: { grade } }]
	])('recovers when %s', (_name, payload) => {
		const r = ok(payload);
		expect(r.ok).toBe(true);
		if (r.ok) expect(r.value.measures[0].measureId).toBe('m1');
	});
	it('still fails on genuinely wrong output and names the keys it saw', () => {
		const r = ok({ verdict: 'good', reasons: ['x'] });
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toContain('top-level keys: "verdict", "reasons"');
	});
	it('tells models not to wrap the object', () => {
		const s = schemaInstruction('grade', {});
		expect(s).toContain('do not wrap it in another object');
		expect(s).not.toMatch(/object named "grade"/);
	});
});
