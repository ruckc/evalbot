// Pure helpers for the results matrix cells: per-judge state, the judge-spread strip layout and
// per-judge totals. Used by the Submissions page (summary cells, per-judge grid, Judges tab).

import { gradeContentOutdated } from '#lib/client/documents';
import type { CellAggregate, Criterion, EvalDocument, Grade, PublicJudgeConfig } from '#lib/types';

/** A grade the user (or a queue cancel) stopped — not a failure. */
export const isCancelled = (g: Pick<Grade, 'status' | 'error'>) =>
	g.status === 'error' && g.error === 'Cancelled';

/** Why a done grade is outdated, or null when current (same rules as the server's isGradeStale). */
export function gradeStaleReason(
	g: Grade,
	criterion: Pick<Criterion, 'hash'> | undefined,
	judge: Pick<PublicJudgeConfig, 'configHash'> | undefined,
	doc: EvalDocument | undefined | null
): string | null {
	if (g.status !== 'done') return null;
	if (criterion && g.criterionHash !== criterion.hash) return 'The criterion changed since grading';
	if (judge && g.judgeHash !== judge.configHash)
		return "The judge's model, temperature or persona changed since grading";
	if (gradeContentOutdated(g, doc))
		return "The submission's files changed since grading (files added, removed or reprocessed)";
	return null;
}

export type JudgeCellState = 'done' | 'outdated' | 'pending' | 'error' | 'cancelled' | 'missing';

export interface JudgeCell {
	judgeId: string;
	judge: PublicJudgeConfig | undefined;
	grade: Grade | undefined;
	state: JudgeCellState;
	/** Outdated reason, or the error message. */
	note: string | null;
}

export function judgeCellState(
	g: Grade | undefined,
	criterion: Pick<Criterion, 'hash'> | undefined,
	judge: PublicJudgeConfig | undefined,
	doc: EvalDocument | undefined | null
): { state: JudgeCellState; note: string | null } {
	if (!g) return { state: 'missing', note: null };
	if (g.status === 'queued' || g.status === 'running') return { state: 'pending', note: null };
	if (isCancelled(g)) return { state: 'cancelled', note: null };
	if (g.status === 'error') return { state: 'error', note: g.error };
	const reason = gradeStaleReason(g, criterion, judge, doc);
	return reason ? { state: 'outdated', note: reason } : { state: 'done', note: null };
}

/**
 * One entry per enabled judge, in the given order. Grades of disabled judges are left out, as they
 * are from the cell mean.
 */
export function cellJudges(
	cell: CellAggregate | undefined,
	enabled: PublicJudgeConfig[],
	criterion: Pick<Criterion, 'hash'> | undefined,
	doc: EvalDocument | undefined | null
): JudgeCell[] {
	const byJudge = new Map((cell?.grades ?? []).map((g) => [g.judgeId, g]));
	return enabled.map((judge) => {
		const grade = byJudge.get(judge.id);
		return { judgeId: judge.id, judge, grade, ...judgeCellState(grade, criterion, judge, doc) };
	});
}

export interface CellCounts {
	pending: number;
	error: number;
	cancelled: number;
	outdated: number;
	missing: number;
	scored: number;
}

export function cellCounts(rows: JudgeCell[]): CellCounts {
	const c: CellCounts = { pending: 0, error: 0, cancelled: 0, outdated: 0, missing: 0, scored: 0 };
	for (const r of rows) {
		if (r.state === 'done' || r.state === 'outdated') c.scored++;
		if (r.state === 'pending') c.pending++;
		else if (r.state === 'error') c.error++;
		else if (r.state === 'cancelled') c.cancelled++;
		else if (r.state === 'outdated') c.outdated++;
		else if (r.state === 'missing') c.missing++;
	}
	return c;
}

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

/** "6 judges: scores 2, 3, 3, 3, 4, 4; mean 3.2" (+ pending / errors / outdated, when any). */
export function stripAriaLabel(rows: JudgeCell[], mean: number | null): string {
	const scores = rows
		.filter((r) => (r.state === 'done' || r.state === 'outdated') && r.grade?.score != null)
		.map((r) => r.grade!.score as number)
		.sort((a, b) => a - b);
	const c = cellCounts(rows);
	const parts = [`${rows.length} judge${rows.length === 1 ? '' : 's'}`];
	let s = parts[0] + ': ';
	s += scores.length ? `scores ${scores.map(fmt).join(', ')}` : 'no scores yet';
	if (mean !== null) s += `; mean ${fmt(mean)}`;
	const extra: string[] = [];
	if (c.pending) extra.push(`${c.pending} pending`);
	if (c.error) extra.push(`${c.error} failed`);
	if (c.cancelled) extra.push(`${c.cancelled} cancelled`);
	if (c.outdated) extra.push(`${c.outdated} outdated`);
	if (c.missing) extra.push(`${c.missing} not graded`);
	if (extra.length) s += `; ${extra.join(', ')}`;
	return s;
}

export interface DotIn {
	key: string;
	/** 0..1 along the track. */
	pos: number;
}
export interface DotOut {
	key: string;
	x: number;
	/** -1 upper row, 0 centre line, 1 lower row. */
	row: -1 | 0 | 1;
}

/**
 * Lays out judge dots on a track `width` px wide. Dots at the same position fan out sideways in two
 * alternating rows (so 6–10 identical scores stay countable); a lone dot that collides with a neighbour
 * moves to the row away from it. Never more than two rows.
 */
export function layoutDots(dots: DotIn[], width: number, r = 3): DotOut[] {
	const pad = r + 1;
	const span = Math.max(1, width - 2 * pad);
	const gap = 2 * r + 1; // centre-to-centre distance at which two dots touch
	const clampX = (x: number) => Math.min(width - pad, Math.max(pad, x));
	const groups = new Map<number, DotIn[]>();
	for (const d of dots) {
		const x = Math.round(pad + Math.min(1, Math.max(0, d.pos)) * span);
		const g = groups.get(x) ?? [];
		g.push(d);
		groups.set(x, g);
	}
	const out: DotOut[] = [];
	for (const [x, g] of [...groups].sort((a, b) => a[0] - b[0])) {
		if (g.length === 1) {
			out.push({ key: g[0].key, x, row: 0 });
			continue;
		}
		g.forEach((d, i) =>
			out.push({
				key: d.key,
				x: clampX(x + (i - (g.length - 1) / 2) * (gap / 2)),
				row: i % 2 === 0 ? -1 : 1
			})
		);
	}
	// lone dots touching a neighbour step off the centre line
	out.sort((a, b) => a.x - b.x);
	for (let i = 0; i < out.length; i++) {
		const d = out[i];
		if (d.row !== 0) continue;
		const near = out.filter((o, j) => j !== i && Math.abs(o.x - d.x) < gap);
		if (!near.length) continue;
		const up = near.filter((o) => o.row === -1).length;
		const down = near.filter((o) => o.row === 1).length;
		const centred = near.filter((o) => o.row === 0);
		if (up < down) d.row = -1;
		else if (down < up) d.row = 1;
		else d.row = centred.length && centred[0].x < d.x ? 1 : -1;
		if (d.row === 1) for (const c of centred) if (c.x < d.x) c.row = -1;
	}
	return out;
}

/**
 * Effective weight of each leaf: Π over the path root→leaf of (weight / Σ sibling weights), negative
 * weights as 0, a zero-sum sibling group split equally. Client copy of the server's
 * `effectiveLeafWeights` (#lib/server/scoring) — server modules can't be imported in the browser;
 * a unit test keeps the two in step.
 */
export function effectiveLeafWeights(
	criteria: Pick<Criterion, 'id' | 'parentId' | 'weight'>[]
): Map<string, number> {
	const byId = new Map(criteria.map((c) => [c.id, c]));
	const siblings = new Map<string | null, typeof criteria>();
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
	const parents = new Set(criteria.map((c) => c.parentId).filter(Boolean));
	const out = new Map<string, number>();
	for (const leaf of criteria) {
		if (parents.has(leaf.id)) continue;
		let w = 1;
		const seen = new Set<string>();
		for (
			let n: (typeof criteria)[number] | undefined = leaf;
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

/**
 * One judge's weighted total (0..100) for a submission, computed like the document total but from
 * that judge's done grades only (outdated ones included, as in the document total). null when the
 * judge has no done grade on any leaf.
 */
export function judgeTotal(
	grades: (Grade | undefined)[],
	leafIds: string[],
	weights: Map<string, number>
): { total: number | null; complete: boolean } {
	let acc = 0,
		wsum = 0,
		n = 0,
		plain = 0;
	leafIds.forEach((id, i) => {
		const g = grades[i];
		if (!g || g.status !== 'done' || g.normalized === null) return;
		const w = weights.get(id) ?? 0;
		acc += w * g.normalized;
		wsum += w;
		plain += g.normalized;
		n++;
	});
	if (!n) return { total: null, complete: false };
	return { total: (wsum > 0 ? acc / wsum : plain / n) * 100, complete: n === leafIds.length };
}

/** |judge − mean| on the normalized scale above which a judge's score is highlighted as an outlier. */
export const outlierThreshold = (disagreementThreshold: number) => disagreementThreshold * 1.5;

/** Short, unique labels for judges ("GS", "GS2"…), for narrow column headers. */
export function shortJudgeLabels(judges: { id: string; label: string }[]): Map<string, string> {
	const out = new Map<string, string>();
	const used = new Map<string, number>();
	for (const j of judges) {
		const words = j.label.split(/[\s\-_·()]+/).filter(Boolean);
		let s =
			words.length > 1
				? words
						.slice(0, 3)
						.map((w) => w[0])
						.join('')
				: j.label.slice(0, 3);
		s = s.toUpperCase() || '?';
		const n = (used.get(s) ?? 0) + 1;
		used.set(s, n);
		out.set(j.id, n > 1 ? `${s}${n}` : s);
	}
	return out;
}
