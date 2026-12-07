// What happens to a submission's text on its way to the judges: per page, what text extraction read
// and what judges receive (hidden-text policy, screening flags and excluded files applied); and whether
// the submission fits each judge's document budget. Grading never cuts a submission: one that doesn't
// fit a judge's budget is not graded by that judge until files are excluded or the budget is raised.
import type { DocumentPage, EvalDocument, JudgeConfig, SubmissionFit } from '#lib/types';
import * as repo from '#lib/server/repo';
import { RepoError } from '#lib/server/repo';
import { buildDocumentPrefix, maxDocChars } from './grade';

export interface TextPage {
	fileId: string;
	fileName: string;
	page: number;
	/** What text extraction read from the file. */
	extracted: string;
	/** What judges receive for this page (hidden text removed/annotated, flagged passages marked). */
	judge: string;
	/** Its file is excluded from judging (judges receive nothing from it). */
	excluded: boolean;
}

export interface BudgetCut {
	/** Enabled judges sharing this document budget, who won't grade the submission as it is. */
	judges: string[];
	maxChars: number;
	/** Pages over that budget. */
	omitted: { fileId: string; page: number }[];
}

export type { SubmissionFit };

/** Whether `doc` fits each of `judges`' budgets (empty `tooLargeFor`: it fits them all). */
export function submissionFit(doc: EvalDocument, judges: JudgeConfig[]): SubmissionFit {
	const rubric = repo.getRubric(doc.rubricId);
	if (!rubric) throw new RepoError('Rubric not found', 404);
	const view = repo.getJudgeView(doc.id).pages;
	const raw = repo.getDocumentPages(doc.id);
	const size = (pages: DocumentPage[], fileId: string) =>
		pages.filter((p) => p.fileId === fileId).reduce((a, p) => a + (p.text?.length ?? 0), 0);
	const byBudget = new Map<number, ReturnType<typeof buildDocumentPrefix>>();
	const prefixFor = (budget: number) => {
		if (!byBudget.has(budget)) byBudget.set(budget, buildDocumentPrefix(rubric, doc, view, budget));
		return byBudget.get(budget)!;
	};
	const tooLargeFor = judges.flatMap((j) => {
		const budget = maxDocChars(j);
		return prefixFor(budget).omittedPages.length ? [{ judgeId: j.id, label: j.label, budget }] : [];
	});
	return {
		documentId: doc.id,
		filename: doc.filename,
		chars: buildDocumentPrefix(rubric, doc, view, Number.MAX_SAFE_INTEGER).totalChars,
		tooLargeFor,
		files: doc.files.map((f) => ({
			id: f.id,
			filename: f.filename,
			chars: f.excluded ? size(raw, f.id) : size(view, f.id),
			excluded: f.excluded
		}))
	};
}

/**
 * A rubric's ready submissions (or `documentIds`) that are too large for some of `judgeIds` (default:
 * the enabled judges), with their per-file sizes.
 */
export function oversizedSubmissions(
	rubricId: string,
	opts: { documentIds?: string[]; judgeIds?: string[] } = {}
): SubmissionFit[] {
	const judges = repo
		.listJudges()
		.filter((j) => (opts.judgeIds?.length ? opts.judgeIds.includes(j.id) : j.enabled));
	if (!judges.length) return [];
	return repo
		.listDocuments(rubricId)
		.filter(
			(d) => d.status === 'ready' && (!opts.documentIds?.length || opts.documentIds.includes(d.id))
		)
		.map((d) => submissionFit(d, judges))
		.filter((f) => f.tooLargeFor.length > 0);
}

export interface SubmissionText {
	hiddenTextPolicy: string;
	pages: TextPage[];
	/** Only budgets that actually cut pages. */
	cuts: BudgetCut[];
}

const key = (p: { fileId: string; page: number }) => `${p.fileId}|${p.page}`;

export function submissionText(documentId: string): SubmissionText {
	const doc = repo.getDocument(documentId);
	if (!doc) throw new RepoError('Submission not found', 404);
	const rubric = repo.getRubric(doc.rubricId);
	if (!rubric) throw new RepoError('Rubric not found', 404);
	const raw = repo.getDocumentPages(documentId);
	const view: DocumentPage[] = repo.getJudgeView(documentId).pages;
	const judgeText = new Map(view.map((p) => [key(p), p.text ?? '']));
	const excluded = new Set(doc.files.filter((f) => f.excluded).map((f) => f.id));
	const pages = raw.map((p): TextPage => ({
		fileId: p.fileId,
		fileName: p.fileName,
		page: p.page,
		extracted: p.text ?? '',
		judge: judgeText.get(key(p)) ?? '',
		excluded: excluded.has(p.fileId)
	}));

	const byBudget = new Map<number, string[]>();
	for (const j of repo.listJudges().filter((x) => x.enabled)) {
		const chars = maxDocChars(j);
		byBudget.set(chars, [...(byBudget.get(chars) ?? []), j.label]);
	}
	const cuts: BudgetCut[] = [];
	for (const [maxChars, judges] of byBudget) {
		const { omittedPages } = buildDocumentPrefix(rubric, doc, view, maxChars);
		if (omittedPages.length) cuts.push({ judges, maxChars, omitted: omittedPages });
	}
	return { hiddenTextPolicy: repo.getSettings().integrity.hiddenTextPolicy, pages, cuts };
}
