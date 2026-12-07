// The results report as plain data, organized submission → criterion → judge (rendered by ./pdf).
import type {
	Criterion,
	EvalDocument,
	Evidence,
	Grade,
	PublicJudgeConfig,
	ReportSummary,
	ResultsMatrix
} from '#lib/types';
import { HttpError } from '#lib/server/http';
import { buildMatrix, isGradeStale, leafCriteria } from '#lib/server/scoring';
import * as repo from '#lib/server/repo';
import { STANCES } from '#lib/personas';
import { isSummaryCurrent, listSummaries } from '#lib/server/engine/reportSummary';

function perspectiveOf(j: PublicJudgeConfig | undefined): string | null {
	if (!j) return null;
	const stance = STANCES.find((s) => s.value === j.persona.stance)?.label ?? j.persona.stance;
	return [j.persona.role.trim() || 'Impartial evaluator', stance].join(' · ');
}

export interface ReportEvidence {
	quote: string;
	file: string | null;
	page: number | null;
	verified: boolean;
	source: Evidence['source'] | null;
}

export interface ReportMeasure {
	/** The measure's question, or "Direct score" for a criterion without measures. */
	question: string;
	value: number;
	/** Top of the measure's range (1 for yes/no); null for a direct score. */
	max: number | null;
	kind: 'boolean' | 'scale' | 'direct';
	rationale: string;
	evidence: ReportEvidence[];
}

export interface ReportJudgeGrade {
	judgeLabel: string;
	model: string | null;
	/** The judge's persona in a few words, e.g. "Compliance reviewer · skeptical". */
	perspective: string | null;
	status: Grade['status'];
	score: number | null;
	confidence: number | null;
	summary: string;
	error: string | null;
	/** Graded before the criterion, the judge or the submission's files last changed. */
	outdated: boolean;
	measures: ReportMeasure[];
}

export interface ReportCriterion {
	/** Title with its parents, e.g. "Technical > Staffing". */
	path: string;
	scaleMin: number;
	scaleMax: number;
	/** Mean of the judges' done scores. */
	meanScore: number | null;
	disagreement: boolean;
	judges: ReportJudgeGrade[];
	/** The report model's synthesis (summary report only); null when none was generated yet. */
	summary: ReportSummary | null;
	/** Whether `summary` was made from the judges' current grades (false: they changed since). */
	summaryCurrent: boolean;
}

export interface ReportSubmission {
	filename: string;
	/** Weighted total on 0..100. */
	total: number | null;
	complete: boolean;
	integrity: string;
	criteria: ReportCriterion[];
}

export interface ReportModel {
	rubricName: string;
	rubricVersion: number;
	generatedAt: string;
	hiddenTextPolicy: string;
	judges: { label: string; model: string }[];
	submissions: ReportSubmission[];
}

/** One-line integrity summary, e.g. "2 high, 1 warning, 3 info; 120 hidden chars; screening done". */
export function integritySummary(
	d: EvalDocument,
	evidence: { hiddenEvidence?: number; flaggedEvidence?: number } | undefined
): string {
	const parts: string[] = [];
	const s = d.integrity;
	if (!s) parts.push('not scanned');
	else {
		parts.push(s.findings ? `${s.high} high, ${s.warning} warning, ${s.info} info` : 'no findings');
		if (s.hiddenChars) parts.push(`${s.hiddenChars} hidden chars`);
	}
	if (d.screening.status !== 'none') parts.push(`screening ${d.screening.status}`);
	if (evidence?.hiddenEvidence)
		parts.push(`${evidence.hiddenEvidence} evidence quotes from hidden text`);
	if (evidence?.flaggedEvidence)
		parts.push(`${evidence.flaggedEvidence} evidence quotes from flagged passages`);
	return parts.join('; ');
}

/** "Parent > Child" titles of a criterion. */
export function criterionPath(c: Criterion, byId: Map<string, Criterion>): string {
	const parts = [c.title];
	for (let p = c.parentId ? byId.get(c.parentId) : undefined; p;) {
		parts.unshift(p.title);
		p = p.parentId ? byId.get(p.parentId) : undefined;
	}
	return parts.join(' > ');
}

function measuresOf(c: Criterion, g: Grade): ReportMeasure[] {
	const evidence = (e: Evidence[]): ReportEvidence[] =>
		e.map((x) => ({
			quote: x.quote,
			file: x.file,
			page: x.page,
			verified: x.verified,
			source: x.source ?? null
		}));
	return g.measureResults.map((r) => {
		const m = c.measures.find((x) => x.id === r.measureId);
		if (!m)
			return {
				question: r.measureId === 'direct' ? 'Direct score' : 'Measure no longer in the criterion',
				value: r.value,
				max: null,
				kind: 'direct' as const,
				rationale: r.rationale,
				evidence: evidence(r.evidence)
			};
		return {
			question: m.question,
			value: r.value,
			max: m.maxValue,
			kind: m.kind,
			rationale: r.rationale,
			evidence: evidence(r.evidence)
		};
	});
}

/**
 * The report for a rubric's results: every submission, or only `documentId` (404 if not in it).
 * `withSummaries` adds each criterion's stored report summary (the summary report).
 */
export function buildReport(
	rubricId: string,
	opts: { documentId?: string; matrix?: ResultsMatrix; withSummaries?: boolean } = {}
): ReportModel {
	const m = opts.matrix ?? buildMatrix(rubricId);
	const byId = new Map(m.criteria.map((c) => [c.id, c]));
	const leaves = leafCriteria(m.criteria);
	const cells = new Map(m.cells.map((c) => [`${c.documentId}|${c.criterionId}`, c]));
	const totals = new Map(m.summaries.map((s) => [s.documentId, s]));
	const judgeOrder = new Map(m.judges.map((j, i) => [j.id, i]));
	const judges = new Map(m.judges.map((j) => [j.id, j]));
	const documents = opts.documentId
		? m.documents.filter((d) => d.id === opts.documentId)
		: m.documents;
	if (opts.documentId && !documents.length) throw new HttpError(404, 'Submission not found');
	const summaries = opts.withSummaries
		? new Map(listSummaries(rubricId).map((s) => [`${s.documentId}|${s.criterionId}`, s]))
		: new Map<string, ReportSummary>();

	const submissions = documents.map((d): ReportSubmission => {
		const s = totals.get(d.id);
		return {
			filename: d.filename,
			total: s?.total ?? null,
			complete: s?.complete ?? false,
			integrity: integritySummary(d, s),
			criteria: leaves.map((c): ReportCriterion => {
				const cell = cells.get(`${d.id}|${c.id}`);
				const grades = [...(cell?.grades ?? [])].sort(
					(a, b) =>
						(judgeOrder.get(a.judgeId) ?? Infinity) - (judgeOrder.get(b.judgeId) ?? Infinity)
				);
				const summary = summaries.get(`${d.id}|${c.id}`) ?? null;
				return {
					summary,
					summaryCurrent: summary ? isSummaryCurrent(summary, c) : false,
					path: criterionPath(c, byId),
					scaleMin: c.scaleMin,
					scaleMax: c.scaleMax,
					meanScore: cell?.meanScore ?? null,
					disagreement: cell?.disagreement ?? false,
					judges: grades.map((g): ReportJudgeGrade => {
						const j = judges.get(g.judgeId);
						return {
							judgeLabel: j?.label ?? 'Removed judge',
							model: j?.model ?? null,
							perspective: perspectiveOf(j),
							status: g.status,
							score: g.score,
							confidence: g.confidence,
							summary: g.summary,
							error: g.error,
							outdated:
								g.status === 'done' && isGradeStale(g, c.hash, j?.configHash, d.contentHash),
							measures: g.status === 'done' ? measuresOf(c, g) : []
						};
					})
				};
			})
		};
	});

	const used = new Set(m.cells.flatMap((c) => c.grades.map((g) => g.judgeId)));
	return {
		rubricName: m.rubric.name,
		rubricVersion: m.rubric.version,
		generatedAt: new Date().toISOString(),
		hiddenTextPolicy: repo.getSettings().integrity.hiddenTextPolicy,
		judges: m.judges.filter((j) => used.has(j.id)).map((j) => ({ label: j.label, model: j.model })),
		submissions
	};
}
