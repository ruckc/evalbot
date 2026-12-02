import { describe, expect, it } from 'vitest';
import type { Criterion, Rubric } from '#lib/types';
import { authoredHash, criterionHash, measureId, stableStringify } from './hash';

const rubric: Rubric = {
	id: 'r1',
	name: 'R',
	description: '',
	context: 'ctx',
	version: 1,
	assumptions: [{ id: 'a1', text: 'assume X', source: 'user', createdAt: 't' }],
	defaultLevels: [],
	createdAt: 't',
	updatedAt: 't'
};

const crit: Criterion = {
	id: 'c1',
	rubricId: 'r1',
	parentId: null,
	order: 0,
	title: 'Staffing',
	description: 'Key personnel',
	weight: 1,
	scaleMin: 0,
	scaleMax: 4,
	levels: [{ score: 0, label: 'Bad', descriptor: 'x' }],
	levelsMode: 'custom',
	assumptions: [],
	measures: [],
	compileStatus: 'uncompiled',
	hash: '',
	updatedAt: 't'
};

describe('stableStringify', () => {
	it('is key-order independent', () => {
		expect(stableStringify({ b: 1, a: [{ y: 2, x: 1 }] })).toBe(
			stableStringify({ a: [{ x: 1, y: 2 }], b: 1 })
		);
	});
});

describe('criterionHash', () => {
	const base = criterionHash(crit, rubric);
	it('is deterministic', () => {
		expect(criterionHash({ ...crit }, { ...rubric })).toBe(base);
	});
	it('ignores weight, order, parentId, ids and timestamps', () => {
		expect(
			criterionHash({ ...crit, weight: 5, order: 3, parentId: 'p', updatedAt: 'z' }, rubric)
		).toBe(base);
		expect(
			criterionHash(crit, {
				...rubric,
				version: 9,
				name: 'other',
				assumptions: [{ id: 'zz', text: 'assume X', source: 'chat', createdAt: 'q' }]
			})
		).toBe(base);
	});
	it('changes with authored fields, assumptions, measures, rubric context/assumptions', () => {
		expect(criterionHash({ ...crit, title: 'Staff' }, rubric)).not.toBe(base);
		expect(criterionHash({ ...crit, scaleMax: 5 }, rubric)).not.toBe(base);
		expect(
			criterionHash(
				{ ...crit, assumptions: [{ id: 'a', text: 'n', source: 'user', createdAt: 't' }] },
				rubric
			)
		).not.toBe(base);
		const m = {
			question: 'Q?',
			kind: 'boolean' as const,
			anchors: [],
			maxValue: 1,
			weight: 1,
			evidenceGuidance: ''
		};
		expect(criterionHash({ ...crit, measures: [{ id: measureId(m, 0), ...m }] }, rubric)).not.toBe(
			base
		);
		expect(criterionHash(crit, { ...rubric, context: 'other' })).not.toBe(base);
		expect(criterionHash(crit, { ...rubric, assumptions: [] })).not.toBe(base);
	});
});

describe('authoredHash', () => {
	it('ignores measures and rubric', () => {
		const m = {
			question: 'Q?',
			kind: 'boolean' as const,
			anchors: [],
			maxValue: 1,
			weight: 1,
			evidenceGuidance: ''
		};
		expect(authoredHash({ ...crit, measures: [{ id: 'x', ...m }] })).toBe(authoredHash(crit));
		expect(authoredHash({ ...crit, description: 'changed' })).not.toBe(authoredHash(crit));
	});
});

describe('measureId', () => {
	it('is content-derived and position-aware', () => {
		const m = {
			question: 'Q?',
			kind: 'boolean' as const,
			anchors: [],
			maxValue: 1,
			weight: 1,
			evidenceGuidance: ''
		};
		expect(measureId(m, 0)).toBe(measureId({ ...m }, 0));
		expect(measureId(m, 0)).not.toBe(measureId(m, 1));
		expect(measureId(m, 0)).not.toBe(measureId({ ...m, question: 'R?' }, 0));
	});
});
