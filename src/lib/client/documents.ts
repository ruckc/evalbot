// Helpers for submissions (EvalDocument) made of one or more PDF / Word (.docx) files.

import { resolve } from '$app/paths';
import { api } from '#lib/client/api';
import type { DocumentFile, DocumentPage, EvalDocument, Evidence } from '#lib/types';

/** The submission's files in reading order (tolerates payloads without `files`). */
export function filesOf(d: EvalDocument | undefined | null): DocumentFile[] {
	return (d?.files ?? []).toSorted((a, b) => a.order - b.order);
}

const norm = (s: string) => s.trim().toLowerCase();
const base = (s: string) => s.split(/[\\/]/).pop() ?? s;

/**
 * The file a piece of evidence refers to: matched by filename (exact, then case-insensitive, then by
 * archive path or basename), falling back to the first file.
 */
export function evidenceFile(
	d: EvalDocument | undefined | null,
	fileName: string | null
): DocumentFile | undefined {
	const files = filesOf(d);
	if (!files.length) return undefined;
	if (fileName) {
		const n = norm(fileName);
		const hit =
			files.find((f) => f.filename === fileName) ??
			files.find((f) => norm(f.filename) === n) ??
			files.find((f) => f.archivePath !== null && norm(f.archivePath) === n) ??
			files.find((f) => norm(base(f.filename)) === norm(base(fileName)));
		if (hit) return hit;
	}
	return files[0];
}

/** True when the file's page numbers are approximate (a .docx without recorded page breaks). */
export function approxPages(f: DocumentFile | undefined | null): boolean {
	return f?.pageBasis === 'estimated';
}

/** Short page reference: "p. 3", or "p. ~3" when the file's pages are approximate. */
export function pageRef(page: number | null, f?: DocumentFile | null): string {
	if (page === null) return 'page ?';
	return approxPages(f) ? `p. ~${page}` : `p. ${page}`;
}

/** Heading for one page in the text viewer: "Page 3", or "Page ~3 (approximate)". */
export function pageHeading(page: number, f?: DocumentFile | null): string {
	return approxPages(f) ? `Page ~${page} (approximate)` : `Page ${page}`;
}

/** Short file-type label shown next to a file. */
export function kindLabel(f: DocumentFile): string {
	return f.kind === 'docx' ? 'DOCX' : 'PDF';
}

/** For Word files: how page numbers were derived, as a tag label + tooltip. Null for PDFs. */
export function pageBasisHint(f: DocumentFile): { label: string; tip: string } | null {
	if (f.kind !== 'docx') return null;
	if (f.pageBasis === 'rendered')
		return {
			label: 'Pages from Word layout',
			tip: 'Page numbers follow the page breaks Word recorded when the file was last saved, so they should match the document as opened in Word.'
		};
	return {
		label: 'Approximate pages',
		tip: 'This file has no recorded page layout, so its text was split into roughly page-sized chunks. Page numbers are approximate (shown as “p. ~N”).'
	};
}

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
/** `accept` for submission uploads: PDFs, Word files and .zip archives. */
export const SUBMISSION_ACCEPT = `.pdf,.docx,.zip,application/pdf,${DOCX_MIME},application/zip,application/x-zip-compressed`;

/** Opens the extracted-text viewer dialog at a submission (optionally a file and page). */
export type TextViewRequest = { doc: EvalDocument; fileId?: string; page?: number };

/** Why "Reprocess skipped files" is unavailable for a submission without a retained archive. */
export const NO_SOURCE =
	"The original archive wasn't kept for this submission — use Add files to upload the skipped files.";

export const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Why grading can't start for this rubric (no enabled judge, no submission, no criterion), or undefined. */
export function gradingBlock(c: {
	enabledJudges: number;
	submissions: number;
	criteria: number;
}): string | undefined {
	if (c.enabledJudges === 0) return 'Enable at least one judge in Settings';
	if (c.submissions === 0) return 'Upload submissions first';
	if (c.criteria === 0) return 'Add criteria first';
	return undefined;
}

export function isZipFile(f: File | undefined): boolean {
	if (!f) return false;
	return /\.zip$/i.test(f.name) || f.type === 'application/zip' || f.type.includes('x-zip');
}

/**
 * In-app link to the extracted-text viewer on the Submissions tab, opened at a file (and page).
 * Used for Word files, which the browser can't display.
 */
export function textViewerHref(d: EvalDocument, fileId?: string, page?: number | null): string {
	const q = new URLSearchParams({ view: d.id });
	if (fileId) q.set('file', fileId);
	if (page) q.set('page', String(page));
	return `${resolve('/rubrics/[id]/submissions', { id: d.rubricId })}?${q}`;
}

/**
 * URL for the cited file at the cited page: a PDF opens in the browser's viewer at `#page=N`; a Word
 * file opens the in-app text viewer at that page (the browser can't display .docx).
 */
export function evidenceHref(d: EvalDocument | undefined | null, ev: Evidence): string | undefined {
	if (!d) return undefined;
	const f = evidenceFile(d, ev.file);
	if (!f)
		return ev.page ? `${api.documentFileUrl(d.id)}#page=${ev.page}` : api.documentFileUrl(d.id);
	if (f.kind === 'docx') return textViewerHref(d, f.id, ev.page);
	return api.documentFilePageUrl(d.id, f.id, ev.page);
}

/**
 * Short label for evidence: "`file` · p. N" (file shown only for multi-file submissions or when cited;
 * "p. ~N" when the file's pages are approximate).
 */
export function evidenceLabel(d: EvalDocument | undefined | null, ev: Evidence): string {
	const pg = pageRef(ev.page, evidenceFile(d, ev.file));
	const multi = filesOf(d).length > 1;
	if (!multi && !ev.file) return pg;
	const name = ev.file ?? evidenceFile(d, null)?.filename;
	return name ? `${name} · ${pg}` : pg;
}

/** True when a grade was made on different submission content (files added, removed or reprocessed). */
export function gradeContentOutdated(
	g: { documentHash?: string | null },
	d: EvalDocument | undefined | null
): boolean {
	return !!d?.contentHash && !!g.documentHash && g.documentHash !== d.contentHash;
}

export interface FilePages {
	fileId: string;
	fileName: string;
	file: DocumentFile | undefined;
	pages: DocumentPage[];
}

/** Groups pages by file, in the submission's file order (files without text still appear). */
export function groupPages(d: EvalDocument | undefined | null, pages: DocumentPage[]): FilePages[] {
	const groups = new Map<string, FilePages>();
	for (const f of filesOf(d))
		groups.set(f.id, { fileId: f.id, fileName: f.filename, file: f, pages: [] });
	for (const p of pages) {
		const key = p.fileId ?? '';
		let g = groups.get(key);
		if (!g) {
			g = {
				fileId: key,
				fileName: p.fileName ?? d?.filename ?? 'Document',
				file: undefined,
				pages: []
			};
			groups.set(key, g);
		}
		g.pages.push(p);
	}
	for (const g of groups.values()) g.pages.sort((a, b) => a.page - b.page);
	return [...groups.values()];
}
