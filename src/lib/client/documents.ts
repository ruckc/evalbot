// Helpers for submissions (EvalDocument) made of one or more PDF files.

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

/** URL opening the cited file at the cited page, in the browser's PDF viewer. */
export function evidenceHref(d: EvalDocument | undefined | null, ev: Evidence): string | undefined {
	if (!d) return undefined;
	const f = evidenceFile(d, ev.file);
	if (!f)
		return ev.page ? `${api.documentFileUrl(d.id)}#page=${ev.page}` : api.documentFileUrl(d.id);
	return api.documentFilePageUrl(d.id, f.id, ev.page);
}

/** Short label for evidence: "`file` · p. N" (file shown only for multi-file submissions or when cited). */
export function evidenceLabel(d: EvalDocument | undefined | null, ev: Evidence): string {
	const pg = ev.page === null ? 'page ?' : `p. ${ev.page}`;
	const multi = filesOf(d).length > 1;
	if (!multi && !ev.file) return pg;
	const name = ev.file ?? evidenceFile(d, null)?.filename;
	return name ? `${name} · ${pg}` : pg;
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
