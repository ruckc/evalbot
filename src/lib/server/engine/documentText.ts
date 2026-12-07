// What happened to a submission's text on its way to the judges, page by page: the text extraction
// read, the text judges receive (hidden-text policy and screening flags applied), and the pages each
// group of judges never sees because the document is over their provider's character budget.
import type { DocumentPage } from '#lib/types';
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
}

export interface BudgetCut {
	/** Enabled judges sharing this document budget (their provider kind's). */
	judges: string[];
	maxChars: number;
	/** Pages left out for them. */
	omitted: { fileId: string; page: number }[];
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
	const pages = raw.map((p): TextPage => ({
		fileId: p.fileId,
		fileName: p.fileName,
		page: p.page,
		extracted: p.text ?? '',
		judge: judgeText.get(key(p)) ?? ''
	}));

	const byBudget = new Map<number, string[]>();
	for (const j of repo.listJudges().filter((x) => x.enabled)) {
		const chars = maxDocChars(j.provider);
		byBudget.set(chars, [...(byBudget.get(chars) ?? []), j.label]);
	}
	const cuts: BudgetCut[] = [];
	for (const [maxChars, judges] of byBudget) {
		const { omittedPages } = buildDocumentPrefix(rubric, doc, view, maxChars);
		if (omittedPages.length) cuts.push({ judges, maxChars, omitted: omittedPages });
	}
	return { hiddenTextPolicy: repo.getSettings().integrity.hiddenTextPolicy, pages, cuts };
}
