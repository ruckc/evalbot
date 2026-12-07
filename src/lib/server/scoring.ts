// Deterministic scoring + results aggregation.
//
// Aggregation rules (documented contract):
// - Only LEAF criteria (criteria with no children) are graded and scored. Parent criteria are groupings.
// - A cell (document × leaf criterion) aggregates the latest grade of each judge. Means / std-dev use
//   the `done` grades of ENABLED judges (disabled judges' grades are still listed in `cell.grades`).
//   std-dev is the population std-dev of normalized scores; with < 2 grades it is 0.
// - cell.stale: any done grade (enabled judge) whose criterionHash ≠ criterion.hash or whose
//   judgeHash ≠ that judge's configHash (model/temperature/persona changed), or whose documentHash ≠
//   the document's contentHash (files added/removed/reprocessed), or an enabled judge
//   with no usable grade (missing or errored) that is not currently queued/running.
// - cell.pending: any grade queued/running.
// - cell.disagreement: stdDevNormalized > settings.disagreementThreshold.
// - Effective leaf weight = Π over the path root→leaf of (node.weight / Σ sibling weights), with
//   negative weights treated as 0 (a sibling group summing to 0 splits equally). So weights are
//   relative within each sibling group, and a section's weight is shared among its children.
// - Document total (0..100) = Σ(effWeight × meanNormalized) / Σ effWeight over leaf cells that have a
//   meanNormalized, × 100 (unweighted mean if those weights sum to 0). null if no cell is graded.
//   `complete` = every leaf cell has a mean and is neither stale nor pending.
import type {
	AppSettings,
	CellAggregate,
	Criterion,
	DocumentSummary,
	EvalDocument,
	Grade,
	PublicJudgeConfig,
	MeasureResult,
	ResultsMatrix,
	Rubric
} from '#lib/types';
import * as repo from './repo';

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Derive a criterion score from measure results.
 * normalized = Σ(weight_i × value_i/maxValue_i) / Σ weight_i; score = scaleMin + normalized × (scaleMax − scaleMin).
 * Missing results count as 0; values are clamped to 0..maxValue.
 *
 * Criteria with no measures: the judge gives a direct score, passed as a single MeasureResult whose
 * `value` is the score on scaleMin..scaleMax (measureId is ignored). See also `scoreFromDirect`.
 */
export function scoreFromMeasures(
	c: Criterion,
	results: MeasureResult[]
): { score: number; normalized: number } {
	if (!c.measures.length) {
		return scoreFromDirect(c, results[0]?.value ?? c.scaleMin);
	}
	const byId = new Map(results.map((r) => [r.measureId, r]));
	const weights = c.measures.map((m) => (Number.isFinite(m.weight) && m.weight > 0 ? m.weight : 0));
	let wsum = weights.reduce((a, b) => a + b, 0);
	const eff = wsum > 0 ? weights : c.measures.map(() => 1);
	wsum = wsum > 0 ? wsum : c.measures.length;
	let acc = 0;
	c.measures.forEach((m, i) => {
		const max = m.maxValue > 0 ? m.maxValue : 1;
		const v = byId.get(m.id)?.value;
		const frac = typeof v === 'number' && Number.isFinite(v) ? clamp(v, 0, max) / max : 0;
		acc += eff[i] * frac;
	});
	const normalized = acc / wsum;
	return { normalized, score: c.scaleMin + normalized * (c.scaleMax - c.scaleMin) };
}

/** Direct score (criteria without measures): clamp to the scale and normalize. */
export function scoreFromDirect(
	c: Criterion,
	score: number
): { score: number; normalized: number } {
	const range = c.scaleMax - c.scaleMin;
	const s = clamp(Number.isFinite(score) ? score : c.scaleMin, c.scaleMin, c.scaleMax);
	return { score: s, normalized: range > 0 ? (s - c.scaleMin) / range : 0 };
}

export function leafCriteria(criteria: Criterion[]): Criterion[] {
	const parents = new Set(criteria.map((c) => c.parentId).filter((p): p is string => !!p));
	return criteria.filter((c) => !parents.has(c.id));
}

/** Effective weight of each leaf (product of sibling-normalized weights along its ancestor path). */
export function effectiveLeafWeights(criteria: Criterion[]): Map<string, number> {
	const byId = new Map(criteria.map((c) => [c.id, c]));
	const siblings = new Map<string | null, Criterion[]>();
	for (const c of criteria) {
		const p = c.parentId && byId.has(c.parentId) ? c.parentId : null;
		const list = siblings.get(p) ?? [];
		list.push(c);
		siblings.set(p, list);
	}
	const local = new Map<string, number>();
	for (const list of siblings.values()) {
		const ws = list.map((c) => (Number.isFinite(c.weight) && c.weight > 0 ? c.weight : 0));
		const sum = ws.reduce((a, b) => a + b, 0);
		list.forEach((c, i) => local.set(c.id, sum > 0 ? ws[i] / sum : 1 / list.length));
	}
	const out = new Map<string, number>();
	for (const leaf of leafCriteria(criteria)) {
		let w = 1;
		const seen = new Set<string>();
		for (
			let n: Criterion | undefined = leaf;
			n && !seen.has(n.id);
			n = n.parentId ? byId.get(n.parentId) : undefined
		) {
			seen.add(n.id);
			w *= local.get(n.id) ?? 0;
		}
		out.set(leaf.id, w);
	}
	return out;
}

function mean(xs: number[]): number | null {
	return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

export interface MatrixInput {
	rubric: Rubric;
	criteria: Criterion[];
	documents: EvalDocument[];
	/** Already redacted (computeMatrix is pure: no DB lookups). */
	judges: PublicJudgeConfig[];
	grades: Grade[];
	settings: AppSettings;
}

/**
 * How the summary of a grade made on a cut document starts (grading used to cut submissions over a
 * judge's document budget and noted it here; it now refuses instead).
 */
export const CUT_DOCUMENT_NOTE = '[Document truncated to fit the model context';

/** Whether a grade was made on a submission cut to fit the judge's budget (part of it unseen). */
export const madeOnCutDocument = (g: { summary?: string }) =>
	!!g.summary?.startsWith(CUT_DOCUMENT_NOTE);

/**
 * A done grade is stale when the criterion changed (criterionHash), the judge's grading-relevant
 * config changed (judgeHash vs configHash) or the submission's files changed (documentHash vs
 * document.contentHash), or when it was made on a cut document (the judge never saw all of it).
 * Shared by buildMatrix, the queue's onlyStale filter and the chat agent.
 * An undefined judge/document hash is not compared (unknown judge, or a caller without documents).
 */
export function isGradeStale(
	g: Pick<Grade, 'criterionHash' | 'judgeHash'> & { documentHash?: string; summary?: string },
	criterionHash: string,
	judgeConfigHash: string | undefined,
	documentContentHash?: string
): boolean {
	return (
		madeOnCutDocument(g) ||
		g.criterionHash !== criterionHash ||
		(judgeConfigHash != null && g.judgeHash !== judgeConfigHash) ||
		(documentContentHash != null && (g.documentHash ?? '') !== documentContentHash)
	);
}

/** Evidence quotes of done grades found in hidden text / in screening-flagged passages (Evidence.source). */
export function evidenceSources(grades: Grade[]): { hidden: number; flagged: number } {
	let hidden = 0;
	let flagged = 0;
	for (const g of grades)
		for (const m of g.measureResults)
			for (const e of m.evidence) {
				if (e.source === 'hidden') hidden++;
				else if (e.source === 'flagged') flagged++;
			}
	return { hidden, flagged };
}

/** Pure aggregation (unit-tested). */
export function computeMatrix(input: MatrixInput): ResultsMatrix {
	const { rubric, criteria, documents, judges, grades, settings } = input;
	const leaves = leafCriteria(criteria);
	const enabledIds = new Set(judges.filter((jg) => jg.enabled).map((jg) => jg.id));
	const judgeIds = new Set(judges.map((jg) => jg.id));
	const judgeHash = new Map(judges.map((jg) => [jg.id, jg.configHash]));
	const weights = effectiveLeafWeights(criteria);

	const gradeMap = new Map<string, Grade[]>();
	for (const g of grades) {
		if (!judgeIds.has(g.judgeId)) continue;
		const k = `${g.documentId}|${g.criterionId}`;
		const list = gradeMap.get(k) ?? [];
		list.push(g);
		gradeMap.set(k, list);
	}

	const cells: CellAggregate[] = [];
	const summaries: DocumentSummary[] = [];
	for (const d of documents) {
		let wsum = 0;
		let acc = 0;
		const graded: number[] = [];
		let complete = leaves.length > 0;
		let docHidden = 0;
		let docFlagged = 0;
		for (const c of leaves) {
			const cellGrades = gradeMap.get(`${d.id}|${c.id}`) ?? [];
			const enabledGrades = cellGrades.filter((g) => enabledIds.has(g.judgeId));
			const done = enabledGrades.filter((g) => g.status === 'done' && g.normalized != null);
			const pending = cellGrades.some((g) => g.status === 'queued' || g.status === 'running');
			const normals = done.map((g) => g.normalized as number);
			const meanNormalized = mean(normals);
			const meanScore = mean(done.filter((g) => g.score != null).map((g) => g.score as number));
			let stdDevNormalized: number | null = null;
			if (meanNormalized != null) {
				stdDevNormalized =
					normals.length < 2
						? 0
						: Math.sqrt(
								normals.reduce((a, x) => a + (x - meanNormalized) ** 2, 0) / normals.length
							);
			}
			let stale = done.some((g) =>
				isGradeStale(g, c.hash, judgeHash.get(g.judgeId), d.contentHash)
			);
			for (const jid of enabledIds) {
				const g = enabledGrades.find((x) => x.judgeId === jid);
				if (!g || g.status === 'error' || (g.status === 'done' && g.normalized == null))
					stale = true;
			}
			const { hidden: hiddenEvidence, flagged: flaggedEvidence } = evidenceSources(done);
			docHidden += hiddenEvidence;
			docFlagged += flaggedEvidence;
			cells.push({
				documentId: d.id,
				criterionId: c.id,
				grades: cellGrades,
				meanScore,
				meanNormalized,
				stdDevNormalized,
				disagreement: stdDevNormalized != null && stdDevNormalized > settings.disagreementThreshold,
				stale,
				pending,
				hiddenEvidence,
				flaggedEvidence
			});
			if (meanNormalized == null || stale || pending) complete = false;
			if (meanNormalized != null) {
				const w = weights.get(c.id) ?? 0;
				wsum += w;
				acc += w * meanNormalized;
				graded.push(meanNormalized);
			}
		}
		let total: number | null = null;
		if (graded.length) total = wsum > 0 ? (acc / wsum) * 100 : (mean(graded) as number) * 100;
		summaries.push({
			documentId: d.id,
			total,
			complete,
			hiddenEvidence: docHidden,
			flaggedEvidence: docFlagged
		});
	}

	return {
		rubric,
		criteria,
		documents,
		judges,
		cells,
		summaries
	};
}

export function buildMatrix(rubricId: string): ResultsMatrix {
	const rubric = repo.getRubric(rubricId);
	if (!rubric) throw new repo.RepoError('Rubric not found', 404);
	return computeMatrix({
		rubric,
		criteria: repo.listCriteria(rubricId),
		documents: repo.listDocuments(rubricId),
		judges: repo.listJudges().map((jg) => repo.toPublicJudge(jg)),
		grades: repo.listGrades(rubricId),
		settings: repo.getSettings()
	});
}
