import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
	Criterion,
	EvalDocument,
	Grade,
	JudgeConfig,
	MeasureResult,
	Rubric
} from '#lib/types';

const { closeDb } = await import('#lib/server/db');
const repo = await import('#lib/server/repo');
const { isGradeStale } = await import('#lib/server/scoring');
const { applyRescale, mapThroughLevels, planRescale } = await import('./rescale');

let dir: string;
let rubric: Rubric;
let doc: EvalDocument;
let judge: JudgeConfig;
let judge2: JudgeConfig;
/** Measures (one 0–3 measure), levels 0–3, scale 0–4: the broken setup. */
let measured: Criterion;
/** No measures: direct scores, levels 0–3, scale 0–4. */
let direct: Criterion;
/** Inherits the rubric's default levels. */
let inherits: Criterion;

const LEVELS = [0, 1, 2, 3].map((score) => ({
	score,
	label: `L${score}`,
	descriptor: `d${score}`
}));

function grade(c: Criterion, j: JudgeConfig, results: MeasureResult[], over: Partial<Grade> = {}) {
	const t = new Date().toISOString();
	const g: Grade = {
		id: `${c.id}-${j.id}`,
		rubricId: rubric.id,
		documentId: doc.id,
		criterionId: c.id,
		judgeId: j.id,
		criterionHash: c.hash,
		judgeHash: j.configHash,
		documentHash: doc.contentHash,
		rubricVersion: rubric.version,
		status: 'done',
		measureResults: results,
		score: null,
		normalized: null,
		confidence: 0.9,
		summary: 's',
		error: null,
		durationMs: 1,
		createdAt: t,
		updatedAt: t,
		...over
	};
	return repo.upsertGrade(g);
}

const get = (c: Criterion, j: JudgeConfig) => repo.getGrade(doc.id, c.id, j.id)!;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'evalbot-rescale-'));
	process.env.EVALBOT_DATA_DIR = dir;
	closeDb();
	const p = repo.createProvider({
		label: 'Local',
		kind: 'openai-compatible',
		baseUrl: 'http://127.0.0.1:9',
		exposedModels: ['m'],
		maxConcurrency: 1
	});
	judge = repo.createJudge({ label: 'A', providerId: p.id, model: 'm' });
	judge2 = repo.createJudge({ label: 'B', providerId: p.id, model: 'm' });
	rubric = repo.createRubric({ name: 'R' });
	const [a, b, c] = repo.applyEdits(
		rubric.id,
		[
			{
				op: 'add_criterion',
				criterion: { title: 'Measured', levels: LEVELS, scaleMin: 0, scaleMax: 4 }
			},
			{
				op: 'add_criterion',
				criterion: { title: 'Direct', levels: LEVELS, scaleMin: 0, scaleMax: 4 }
			},
			{ op: 'add_criterion', criterion: { title: 'Inherits' } }
		],
		{ summary: 'setup', source: 'editor' }
	).criteria;
	repo.applyEdits(
		rubric.id,
		[
			{
				op: 'set_measures',
				criterionId: a.id,
				measures: [
					{
						question: 'How strong?',
						kind: 'scale',
						anchors: [0, 1, 2, 3].map((value) => ({ value, descriptor: `v${value}` })),
						maxValue: 3,
						weight: 1,
						evidenceGuidance: ''
					}
				]
			}
		],
		{ summary: 'measures', source: 'editor' }
	);
	measured = repo.getCriterion(a.id)!;
	direct = repo.getCriterion(b.id)!;
	inherits = repo.getCriterion(c.id)!;
	rubric = repo.getRubric(rubric.id)!;
	const d = repo.createDocument({
		rubricId: rubric.id,
		filename: 'v.pdf',
		sizeBytes: 1,
		sha256: 'x'
	});
	repo.updateDocument(d.id, { status: 'ready', pageCount: 1 });
	doc = repo.getDocument(d.id)!;

	const m = measured.measures[0].id;
	// Perfect measure answer → 4 on the 0–4 scale ("scores over 3").
	grade(measured, judge, [{ measureId: m, value: 3, rationale: '', evidence: [] }], {
		score: 4,
		normalized: 1
	});
	// 2 of 3 points, and graded before a criterion change (outdated).
	grade(measured, judge2, [{ measureId: m, value: 2, rationale: '', evidence: [] }], {
		score: 8 / 3,
		normalized: 2 / 3,
		criterionHash: 'old'
	});
	grade(direct, judge, [{ measureId: 'direct', value: 4, rationale: '', evidence: [] }], {
		score: 4,
		normalized: 1
	});
	grade(direct, judge2, [{ measureId: 'direct', value: 1.5, rationale: '', evidence: [] }], {
		score: 1.5,
		normalized: 0.375
	});
});

afterAll(() => {
	closeDb();
	rmSync(dir, { recursive: true, force: true });
});

describe('mapThroughLevels', () => {
	it('maps level to level, interpolates between, clamps outside', () => {
		const from = [0, 1, 2, 3];
		const to = [1, 3, 5, 7];
		expect(from.map((v) => mapThroughLevels(v, from, to))).toEqual(to);
		expect(mapThroughLevels(1.5, from, to)).toBe(4);
		expect(mapThroughLevels(4, from, to)).toBe(7);
		expect(mapThroughLevels(-1, from, to)).toBe(1);
	});
});

describe('rescale levels without regrading', () => {
	it('previews per criterion and validates the new scores', () => {
		const plan = planRescale(rubric.id, { criterionIds: [measured.id, direct.id] }, [1, 3, 5, 7]);
		expect(plan.criteria.map((c) => [c.title, c.method, c.grades])).toEqual([
			['Measured', 'measures', 2],
			['Direct', 'levels', 2]
		]);
		expect(plan.criteria[0]).toMatchObject({ fromScale: [0, 4], toScale: [1, 7] });
		expect(() => planRescale(rubric.id, { criterionIds: [measured.id] }, [1, 3, 5])).toThrow(
			/one new score per level/
		);
		expect(() => planRescale(rubric.id, { criterionIds: [measured.id] }, [1, 3, 3, 7])).toThrow(
			/increase/
		);
	});

	it('refuses while grading of the criteria is queued or running', () => {
		const g = get(direct, judge);
		repo.upsertGrade({ ...g, status: 'queued' });
		try {
			expect(() => applyRescale(rubric.id, { criterionIds: [direct.id] }, [1, 3, 5, 7])).toThrow(
				/queued or running/
			);
		} finally {
			repo.upsertGrade(g);
		}
	});

	it('renumbers levels, sets the scale and rewrites grades; current grades stay current', () => {
		const versionBefore = repo.getRubric(rubric.id)!.version;
		const r = applyRescale(rubric.id, { criterionIds: [measured.id, direct.id] }, [1, 3, 5, 7]);
		expect(r.grades).toBe(4);

		const m = repo.getCriterion(measured.id)!;
		expect(m.levels.map((l) => [l.score, l.label])).toEqual([
			[1, 'L0'],
			[3, 'L1'],
			[5, 'L2'],
			[7, 'L3']
		]);
		expect([m.scaleMin, m.scaleMax]).toEqual([1, 7]);
		expect(m.compileStatus).toBe('compiled'); // measures kept: nothing to recompile

		// Measures: recomputed from the answers on 1–7.
		const g1 = get(m, judge);
		expect(g1).toMatchObject({ score: 7, normalized: 1, criterionHash: m.hash });
		expect(isGradeStale(g1, m.hash, judge.configHash, doc.contentHash)).toBe(false);
		const g2 = get(m, judge2);
		expect(g2.score).toBeCloseTo(5); // 1 + 2/3 × 6
		expect(g2.criterionHash).toBe('old'); // was outdated, stays outdated

		// Direct: level to level, a 4 above the top level clamps to 7.
		const d = repo.getCriterion(direct.id)!;
		expect(get(d, judge)).toMatchObject({ score: 7, normalized: 1, criterionHash: d.hash });
		expect(get(d, judge).measureResults[0].value).toBe(7);
		const low = get(d, judge2);
		expect(low.score).toBe(4); // 1.5 → halfway between 3 and 5
		expect(low.normalized).toBeCloseTo(0.5);

		// Recorded as a rubric change; the inheriting criterion was not touched.
		expect(repo.getRubric(rubric.id)!.version).toBe(versionBefore + 1);
		expect(repo.getCriterion(inherits.id)!.levels).toEqual(inherits.levels);
	});

	it('rescales the rubric default levels and every criterion that inherits them', () => {
		const n = repo.getRubric(rubric.id)!.defaultLevels.length;
		const scores = Array.from({ length: n }, (_, i) => 10 + i * 10);
		const r = applyRescale(rubric.id, { rubricDefaults: true }, scores);
		expect(r.criteria.map((c) => c.title)).toEqual(['Inherits']);
		expect(repo.getRubric(rubric.id)!.defaultLevels.map((l) => l.score)).toEqual(scores);
		const c = repo.getCriterion(inherits.id)!;
		expect(c.levelsMode).toBe('inherit');
		expect([c.scaleMin, c.scaleMax]).toEqual([10, n * 10]);
	});
});
