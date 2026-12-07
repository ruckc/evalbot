// Rescale performance levels without regrading: give each existing level a new score (by position:
// the lowest level gets the first new score…), set the scale to the new levels' range, and rewrite the
// criterion's existing grades for it — no judge is asked again.
//
// - Criteria with measures: the judges answered the measure questions, never the scale or levels, so
//   each grade's score is recomputed from its measure answers on the new scale (normalized unchanged).
//   The measures stay compiled: only the level numbers changed, not what is measured.
// - Criteria without measures: the judges picked a score from the levels, so each score maps level to
//   level (piecewise linear between levels); scores beyond the top / below the bottom level clamp to it.
//
// A grade that was current stays current (its criterionHash follows the criterion); an outdated grade
// stays outdated (rescaled all the same, so its numbers are on the new scale).
import type { Criterion, Grade, ScoreLevel } from '#lib/types';
import * as repo from '#lib/server/repo';
import { RepoError } from '#lib/server/repo';
import { tx } from '#lib/server/db';
import { publish } from '#lib/server/events';
import { scoreFromMeasures } from '#lib/server/scoring';

export type RescaleTarget =
	/** These criteria (each must have as many levels as `newScores`). */
	| { criterionIds: string[] }
	/** The rubric's default levels, and every criterion that inherits them. */
	| { rubricDefaults: true };

export interface RescaleCriterionPlan {
	id: string;
	title: string;
	/** Old level scores, lowest first → new ones. */
	from: number[];
	to: number[];
	fromScale: [number, number];
	toScale: [number, number];
	/** 'measures': recomputed from measure answers; 'levels': mapped level to level. */
	method: 'measures' | 'levels';
	/** Done grades that will be rewritten. */
	grades: number;
}

export interface RescalePlan {
	criteria: RescaleCriterionPlan[];
	grades: number;
}

const sorted = (levels: readonly ScoreLevel[]) => [...levels].sort((a, b) => a.score - b.score);

/** Maps a score through the old → new level scores: piecewise linear, clamped at both ends. */
export function mapThroughLevels(v: number, from: number[], to: number[]): number {
	if (!Number.isFinite(v)) return to[0];
	if (v <= from[0]) return to[0];
	const last = from.length - 1;
	if (v >= from[last]) return to[last];
	for (let i = 0; i < last; i++) {
		if (v <= from[i + 1]) {
			const t = (v - from[i]) / (from[i + 1] - from[i]);
			return to[i] + t * (to[i + 1] - to[i]);
		}
	}
	return to[last];
}

function checkScores(newScores: number[], count: number): void {
	if (newScores.length !== count)
		throw new RepoError(
			`Give one new score per level: ${count} expected, ${newScores.length} given`
		);
	if (!newScores.every(Number.isFinite)) throw new RepoError('New scores must be numbers');
	for (let i = 1; i < newScores.length; i++)
		if (!(newScores[i] > newScores[i - 1]))
			throw new RepoError('New scores must increase from the lowest level to the highest');
}

/** The criteria a target covers (404 / 400 on unknown ids or mismatched level counts). */
function targetCriteria(rubricId: string, target: RescaleTarget, count: number): Criterion[] {
	const all = repo.listCriteria(rubricId);
	if ('rubricDefaults' in target) return all.filter((c) => c.levelsMode === 'inherit');
	return target.criterionIds.map((id) => {
		const c = all.find((x) => x.id === id);
		if (!c) throw new RepoError(`Criterion not found: ${id}`, 404);
		if (c.levels.length !== count)
			throw new RepoError(
				`“${c.title}” has ${c.levels.length} levels, not ${count}: rescale it on its own`
			);
		return c;
	});
}

function levelCount(rubricId: string, target: RescaleTarget): number {
	if ('rubricDefaults' in target) {
		const r = repo.getRubric(rubricId);
		if (!r) throw new RepoError('Rubric not found', 404);
		return r.defaultLevels.length;
	}
	const first = target.criterionIds[0];
	const c = first ? repo.getCriterion(first) : undefined;
	if (!c) throw new RepoError(first ? `Criterion not found: ${first}` : 'Choose criteria', 400);
	return c.levels.length;
}

/** What a rescale would change (nothing is written). */
export function planRescale(
	rubricId: string,
	target: RescaleTarget,
	newScores: number[]
): RescalePlan {
	const count = levelCount(rubricId, target);
	checkScores(newScores, count);
	const grades = repo.listGrades(rubricId).filter((g) => g.status === 'done');
	const criteria = targetCriteria(rubricId, target, count).map((c): RescaleCriterionPlan => {
		const from = sorted(c.levels).map((l) => l.score);
		return {
			id: c.id,
			title: c.title,
			from,
			to: newScores,
			fromScale: [c.scaleMin, c.scaleMax],
			toScale: [newScores[0], newScores[newScores.length - 1]],
			method: c.measures.length ? 'measures' : 'levels',
			grades: grades.filter((g) => g.criterionId === c.id).length
		};
	});
	return { criteria, grades: criteria.reduce((a, c) => a + c.grades, 0) };
}

/** The new level list: each old level (lowest first) with its new score; labels and text kept. */
function renumber(levels: readonly ScoreLevel[], newScores: number[]): ScoreLevel[] {
	return sorted(levels).map((l, i) => ({ ...l, score: newScores[i] }));
}

/** One grade on the rescaled criterion `c` (old level scores `from`). */
function rescaleGrade(g: Grade, c: Criterion, from: number[], to: number[]): Grade {
	if (c.measures.length) {
		const { score, normalized } = scoreFromMeasures(c, g.measureResults);
		return { ...g, score, normalized };
	}
	const measureResults = g.measureResults.map((r) => ({
		...r,
		value: mapThroughLevels(r.value, from, to)
	}));
	const { score, normalized } = scoreFromMeasures(c, measureResults);
	return { ...g, measureResults, score, normalized };
}

export interface RescaleResult extends RescalePlan {
	/** The rubric version after the change. */
	version: number;
}

/**
 * Renumber the levels of the target criteria (or the rubric defaults) and rewrite their grades, in one
 * transaction. Refuses (409) while any of those criteria has grading queued or running.
 */
export function applyRescale(
	rubricId: string,
	target: RescaleTarget,
	newScores: number[]
): RescaleResult {
	const plan = planRescale(rubricId, target, newScores);
	if (!plan.criteria.length) throw new RepoError('No criteria to rescale', 400);
	const ids = new Set(plan.criteria.map((c) => c.id));
	const grades = repo.listGrades(rubricId).filter((g) => ids.has(g.criterionId));
	if (grades.some((g) => g.status === 'queued' || g.status === 'running'))
		throw new RepoError(
			'Grading of these criteria is queued or running: wait for it to finish or cancel it, then rescale',
			409
		);

	const changed: Grade[] = [];
	const result = tx(() => {
		const before = new Map(repo.listCriteria(rubricId).map((c) => [c.id, c]));
		const wasCompiled = new Map(plan.criteria.map((c) => [c.id, repo.measuresCurrent(c.id)]));
		const label =
			plan.criteria.length === 1
				? `“${plan.criteria[0].title}”`
				: `${plan.criteria.length} criteria`;
		const summary = `Rescaled the levels of ${'rubricDefaults' in target ? 'the rubric defaults' : label}: ${plan.criteria[0]?.from.join(', ')} → ${newScores.join(', ')} (existing grades rescaled, not regraded)`;
		const rubric = repo.getRubric(rubricId)!;
		const edits =
			'rubricDefaults' in target
				? [
						{
							op: 'update_rubric' as const,
							patch: { defaultLevels: renumber(rubric.defaultLevels, newScores) }
						}
					]
				: plan.criteria.map((p) => {
						const c = before.get(p.id)!;
						return {
							op: 'update_criterion' as const,
							criterionId: c.id,
							patch: {
								levels: renumber(c.levels, newScores),
								scaleMin: newScores[0],
								scaleMax: newScores[newScores.length - 1]
							}
						};
					});
		const applied = repo.applyEdits(rubricId, edits, { summary, source: 'editor' });

		for (const p of plan.criteria) {
			const old = before.get(p.id)!;
			// Only the level numbers changed: measures compiled before stay compiled.
			const c = wasCompiled.get(p.id) ? repo.keepMeasuresCompiled(p.id)! : repo.getCriterion(p.id)!;
			for (const g of grades) {
				if (g.criterionId !== p.id || g.status !== 'done') continue;
				const current = g.criterionHash === old.hash;
				const next = rescaleGrade(g, c, p.from, p.to);
				changed.push(
					repo.upsertGrade({
						...next,
						criterionHash: current ? c.hash : g.criterionHash,
						rubricVersion: current ? applied.rubric.version : g.rubricVersion,
						updatedAt: new Date().toISOString()
					})
				);
			}
		}
		return { ...plan, version: applied.rubric.version };
	});
	for (const g of changed) publish(rubricId, { type: 'grade', grade: g });
	return result;
}
