import { describe, expect, it } from 'vitest';
import { DEFAULT_ASSISTANT } from '#lib/assistant';
import type {
	AppSettings,
	Criterion,
	EvalDocument,
	Grade,
	PublicJudgeConfig,
	Measure,
	Rubric
} from '#lib/types';
import { DEFAULT_PERSONA } from '#lib/personas';
import {
	computeMatrix,
	effectiveLeafWeights,
	isGradeStale,
	scoreFromDirect,
	scoreFromMeasures
} from './scoring';
import { DEFAULT_GRADING, DEFAULT_INTEGRITY, DEFAULT_REPORT } from './repo';

const T = '2026-01-01T00:00:00.000Z';

function crit(id: string, over: Partial<Criterion> = {}): Criterion {
	return {
		id,
		rubricId: 'r',
		parentId: null,
		order: 0,
		title: id,
		description: '',
		weight: 1,
		scaleMin: 0,
		scaleMax: 4,
		levels: [],
		levelsMode: 'custom',
		assumptions: [],
		measures: [],
		compileStatus: 'uncompiled',
		hash: `h-${id}`,
		updatedAt: T,
		...over
	};
}

const measure = (id: string, maxValue: number, weight = 1): Measure => ({
	id,
	question: id,
	kind: maxValue === 1 ? 'boolean' : 'scale',
	anchors: [],
	maxValue,
	weight,
	evidenceGuidance: ''
});

const mr = (measureId: string, value: number) => ({
	measureId,
	value,
	rationale: '',
	evidence: []
});

describe('scoreFromMeasures', () => {
	const c = crit('c', {
		scaleMin: 1,
		scaleMax: 5,
		measures: [measure('a', 1, 1), measure('b', 4, 3)]
	});

	it('computes weighted normalized and maps onto the scale', () => {
		// (1*1/1 + 3*2/4) / 4 = (1 + 1.5)/4 = 0.625 ; score = 1 + 0.625*4 = 3.5
		const r = scoreFromMeasures(c, [mr('a', 1), mr('b', 2)]);
		expect(r.normalized).toBeCloseTo(0.625);
		expect(r.score).toBeCloseTo(3.5);
	});

	it('treats missing results as 0 and clamps out-of-range values', () => {
		expect(scoreFromMeasures(c, [mr('b', 99)]).normalized).toBeCloseTo(0.75);
		expect(scoreFromMeasures(c, [mr('a', -3)]).normalized).toBe(0);
	});

	it('uses equal weights when all weights are zero', () => {
		const z = crit('z', { measures: [measure('a', 1, 0), measure('b', 1, 0)] });
		expect(scoreFromMeasures(z, [mr('a', 1)]).normalized).toBeCloseTo(0.5);
	});

	it('uses a direct score for criteria without measures', () => {
		const d = crit('d', { scaleMin: 0, scaleMax: 4 });
		expect(scoreFromMeasures(d, [mr('direct', 3)])).toEqual({ score: 3, normalized: 0.75 });
		expect(scoreFromDirect(d, 10)).toEqual({ score: 4, normalized: 1 });
	});
});

describe('effectiveLeafWeights', () => {
	it('multiplies sibling-normalized weights along the path', () => {
		const cs = [
			crit('s1', { weight: 3 }),
			crit('s2', { weight: 1 }),
			crit('a', { parentId: 's1', weight: 1 }),
			crit('b', { parentId: 's1', weight: 2 })
		];
		const w = effectiveLeafWeights(cs);
		expect(w.has('s1')).toBe(false); // not a leaf
		expect(w.get('a')).toBeCloseTo(0.75 * (1 / 3));
		expect(w.get('b')).toBeCloseTo(0.75 * (2 / 3));
		expect(w.get('s2')).toBeCloseTo(0.25);
	});
});

describe('computeMatrix', () => {
	const rubric: Rubric = {
		id: 'r',
		name: 'R',
		description: '',
		context: '',
		version: 1,
		assumptions: [],
		defaultLevels: [],
		createdAt: T,
		updatedAt: T
	};
	const judge = (id: string, enabled = true): PublicJudgeConfig => ({
		id,
		label: id,
		providerId: 'p',
		providerLabel: 'P',
		provider: 'anthropic',
		model: 'm',
		baseUrl: null,
		hasApiKey: true,
		usesEnvKey: false,
		enabled,
		temperature: 0,
		persona: { ...DEFAULT_PERSONA },
		configHash: `jh-${id}`,
		createdAt: T
	});
	const doc: EvalDocument = {
		id: 'd',
		rubricId: 'r',
		filename: 'd.pdf',
		source: 'pdf',
		sizeBytes: 1,
		pageCount: 1,
		sha256: 'x',
		files: [],
		contentHash: 'ch-d',
		hasSource: false,
		skipped: [],
		integrity: null,
		screening: { status: 'none', at: null, error: null },
		status: 'ready',
		error: null,
		uploadedAt: T
	};
	const grade = (
		criterionId: string,
		judgeId: string,
		normalized: number,
		over: Partial<Grade> = {}
	): Grade => ({
		id: `${criterionId}-${judgeId}`,
		rubricId: 'r',
		documentId: 'd',
		criterionId,
		judgeId,
		criterionHash: `h-${criterionId}`,
		judgeHash: `jh-${judgeId}`,
		documentHash: 'ch-d',
		rubricVersion: 1,
		status: 'done',
		measureResults: [],
		score: normalized * 4,
		normalized,
		confidence: 1,
		summary: '',
		error: null,
		durationMs: 1,
		createdAt: T,
		updatedAt: T,
		...over
	});
	const settings: AppSettings = {
		assistant: DEFAULT_ASSISTANT,
		diagnostics: { capturePayloads: 'failures', maxPayloadMB: 500 },
		integrity: DEFAULT_INTEGRITY,
		grading: DEFAULT_GRADING,
		report: DEFAULT_REPORT,
		globalConcurrency: 4,
		disagreementThreshold: 0.2
	};
	const criteria = [
		crit('sec', { weight: 1 }),
		crit('a', { parentId: 'sec', weight: 1 }),
		crit('b', { weight: 3 })
	];

	it('aggregates means, totals, disagreement and redacts keys', () => {
		const m = computeMatrix({
			rubric,
			criteria,
			documents: [doc],
			judges: [judge('j1'), judge('j2')],
			grades: [
				grade('a', 'j1', 1),
				grade('a', 'j2', 0.5),
				grade('b', 'j1', 0.5),
				grade('b', 'j2', 0.5)
			],
			settings
		});
		expect(m.cells).toHaveLength(2); // only leaves: a, b
		const a = m.cells.find((c) => c.criterionId === 'a')!;
		expect(a.meanNormalized).toBeCloseTo(0.75);
		expect(a.meanScore).toBeCloseTo(3);
		expect(a.stdDevNormalized).toBeCloseTo(0.25);
		expect(a.disagreement).toBe(true);
		expect(a.stale).toBe(false);
		const b = m.cells.find((c) => c.criterionId === 'b')!;
		expect(b.disagreement).toBe(false);
		// weights: sec(a)=0.25, b=0.75 → (0.25*0.75 + 0.75*0.5) = 0.5625
		expect(m.summaries[0].total).toBeCloseTo(56.25);
		expect(m.summaries[0].complete).toBe(true);
		expect(m.judges[0]).not.toHaveProperty('apiKey');
		expect(m.judges[0].hasApiKey).toBe(true);
	});

	it('flags stale (hash mismatch / missing enabled judge) and pending; ignores disabled judges in means', () => {
		const m = computeMatrix({
			rubric,
			criteria,
			documents: [doc],
			judges: [judge('j1'), judge('j2'), judge('off', false)],
			grades: [
				grade('a', 'j1', 1, { criterionHash: 'old' }),
				grade('a', 'j2', 1),
				grade('a', 'off', 0),
				grade('b', 'j1', 0.5),
				grade('b', 'j2', 0, { status: 'running', normalized: null, score: null })
			],
			settings
		});
		const a = m.cells.find((c) => c.criterionId === 'a')!;
		expect(a.stale).toBe(true);
		expect(a.meanNormalized).toBe(1);
		expect(a.grades).toHaveLength(3);
		const b = m.cells.find((c) => c.criterionId === 'b')!;
		expect(b.pending).toBe(true);
		expect(b.stale).toBe(false);
		expect(b.meanNormalized).toBe(0.5);
		expect(m.summaries[0].complete).toBe(false);
	});

	it('flags stale for one judge only when its configHash changed (persona edit)', () => {
		const m = computeMatrix({
			rubric,
			criteria,
			documents: [doc],
			judges: [{ ...judge('j1'), configHash: 'jh-j1-new' }, judge('j2')],
			grades: [
				grade('a', 'j1', 1),
				grade('a', 'j2', 1),
				grade('b', 'j1', 0.5),
				grade('b', 'j2', 0.5)
			],
			settings
		});
		expect(m.cells.every((c) => c.stale)).toBe(true);
		expect(isGradeStale(grade('a', 'j1', 1), 'h-a', 'jh-j1-new')).toBe(true);
		expect(isGradeStale(grade('a', 'j2', 1), 'h-a', 'jh-j2')).toBe(false);
		expect(isGradeStale(grade('a', 'j2', 1), 'h-other', 'jh-j2')).toBe(true);
		// Made on a document cut to fit the judge's budget: outdated, whatever the hashes say.
		const cut = {
			...grade('a', 'j2', 1),
			summary:
				'[Document truncated to fit the model context; not shown to this judge: pages 8–23.] Good.'
		};
		expect(isGradeStale(cut, 'h-a', 'jh-j2')).toBe(true);
		const fresh = computeMatrix({
			rubric,
			criteria,
			documents: [doc],
			judges: [judge('j1'), judge('j2')],
			grades: [grade('a', 'j1', 1), grade('a', 'j2', 1)],
			settings
		});
		expect(fresh.cells.find((c) => c.criterionId === 'a')!.stale).toBe(false);
	});

	it('marks cells stale when an enabled judge has no grade, and total null with no grades', () => {
		const m = computeMatrix({
			rubric,
			criteria,
			documents: [doc],
			judges: [judge('j1')],
			grades: [],
			settings
		});
		expect(m.cells.every((c) => c.stale && c.meanNormalized === null)).toBe(true);
		expect(m.summaries[0]).toEqual({
			documentId: 'd',
			total: null,
			hiddenEvidence: 0,
			flaggedEvidence: 0,
			complete: false
		});
	});
});
