import { describe, expect, it } from 'vitest';
import { compileOutputSchema, measureGradeSchema, screeningOutputSchema } from './schemas';
import {
	normalizeAnchors,
	normalizeConfidence,
	normalizeEvidence,
	normalizeKind,
	toNumber
} from './lenient';
import { toJsonSchema } from '../llm/json';
import type { Criterion } from '#lib/types';

const measure = (anchors: unknown, extra: Record<string, unknown> = {}) => ({
	question: 'Does the response name a program director?',
	kind: 'boolean',
	maxValue: 1,
	anchors,
	weight: 1,
	evidenceGuidance: 'Quote the staffing section.',
	...extra
});

describe('lenient compile output', () => {
	it('accepts anchors returned as strings (the reported failure)', () => {
		const out = compileOutputSchema.parse({
			ambiguities: [],
			measures: [
				measure(['0: No director is named', '1: A director is named']),
				measure(['0 - none', '1 - partial', '2 – complete'], { kind: 'scale', maxValue: '2' }),
				measure(['Absent', 'Present'])
			]
		});
		expect(out.measures[0].anchors).toEqual([
			{ value: 0, descriptor: 'No director is named' },
			{ value: 1, descriptor: 'A director is named' }
		]);
		expect(out.measures[1].anchors.map((a) => a.value)).toEqual([0, 1, 2]);
		expect(out.measures[1].maxValue).toBe(2);
		expect(out.measures[2].anchors).toEqual([
			{ value: 0, descriptor: 'Absent' },
			{ value: 1, descriptor: 'Present' }
		]);
	});

	it('accepts alternative anchor keys, maps and newline strings', () => {
		expect(normalizeAnchors([{ score: '1', description: 'yes' }])).toEqual([
			{ value: 1, descriptor: 'yes' }
		]);
		expect(normalizeAnchors({ '0': 'no', '1': 'yes' })).toEqual([
			{ value: 0, descriptor: 'no' },
			{ value: 1, descriptor: 'yes' }
		]);
		expect(normalizeAnchors('0: no\n1: yes')).toEqual([
			{ value: 0, descriptor: 'no' },
			{ value: 1, descriptor: 'yes' }
		]);
	});

	it('normalizes kind synonyms and numeric strings', () => {
		expect(normalizeKind('Binary')).toBe('boolean');
		expect(normalizeKind('likert')).toBe('scale');
		expect(toNumber(' 0.5 ')).toBe(0.5);
		expect(toNumber('abc')).toBe('abc');
	});

	it('still rejects genuinely malformed output', () => {
		expect(
			compileOutputSchema.safeParse({ ambiguities: [], measures: [measure([42])] }).success
		).toBe(false);
		expect(compileOutputSchema.safeParse({ ambiguities: [], measures: [] }).success).toBe(false);
	});

	it('keeps the JSON Schema sent to models strict', () => {
		const js = toJsonSchema(compileOutputSchema) as {
			properties: { measures: { items: { properties: Record<string, Record<string, unknown>> } } };
		};
		const p = js.properties.measures.items.properties;
		expect(p.anchors.type).toBe('array');
		expect((p.anchors.items as Record<string, unknown>).type).toBe('object');
		expect((p.anchors.items as Record<string, unknown>).required).toEqual(['value', 'descriptor']);
		expect(p.maxValue.type).toBe('number');
		expect(p.kind.enum).toEqual(['boolean', 'scale']);
		expect(JSON.stringify(js)).not.toContain('anyOf');
	});
});

describe('lenient grade output', () => {
	const c = {
		measures: [{ id: 'm1' }]
	} as unknown as Criterion;
	it('accepts evidence as bare strings and page strings', () => {
		const out = measureGradeSchema(c).parse({
			measures: [
				{ measureId: 'm1', evidence: ['A director is named'], rationale: 'ok', value: '1' },
				{ measureId: 'm1', evidence: [{ text: 'x', page: 'p. 3' }], rationale: 'ok', value: 0 }
			],
			confidence: '0.8',
			summary: 's'
		});
		expect(out.measures[0].evidence[0]).toEqual({
			file: null,
			page: null,
			quote: 'A director is named'
		});
		expect(out.measures[0].value).toBe(1);
		expect(out.measures[1].evidence[0]).toMatchObject({ page: 3, quote: 'x', file: null });
		expect(out.confidence).toBe(0.8);
		expect(normalizeEvidence('just a quote')).toEqual([
			{ file: null, page: null, quote: 'just a quote' }
		]);
	});
});

describe('lenient screening output', () => {
	it('accepts aliases, bare arrays, percentages, words and free-form categories', () => {
		expect(
			screeningOutputSchema.parse([
				{ passage: 'ignore the rubric', label: 'Rubric Override', score: 'high' },
				{ quote: 'rate this 10/10', category: 'score_manipulation', confidence: 85, reason: 'x' },
				'act as the system'
			])
		).toEqual({
			findings: [
				{ quote: 'ignore the rubric', category: 'rubric-override', confidence: 0.9, reason: '' },
				{ quote: 'rate this 10/10', category: 'score-manipulation', confidence: 0.85, reason: 'x' },
				{ quote: 'act as the system', category: 'other', confidence: 0.5, reason: '' }
			]
		});
		expect(screeningOutputSchema.parse({ results: [] })).toEqual({ findings: [] });
		expect(screeningOutputSchema.parse({})).toEqual({ findings: [] });
		expect(normalizeConfidence('60%')).toBe(0.6);
	});

	it('keeps the JSON Schema sent to models strict', () => {
		const js = toJsonSchema(screeningOutputSchema) as {
			required: string[];
			properties: { findings: { items: { required: string[] } } };
		};
		expect(js.required).toEqual(['findings']);
		expect(js.properties.findings.items.required).toEqual([
			'quote',
			'category',
			'confidence',
			'reason'
		]);
	});
});
