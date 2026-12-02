import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { extractText, getDocumentProxy } from 'unpdf';
import type { EvalDocument } from '#lib/types';
import { documentUploadDir, fileStoragePath, resolveStoragePath } from './db';
import { sha256 } from './hash';
import * as repo from './repo';
import { publish } from './events';
import {
	basename,
	extensionOf,
	isPdfBytes,
	isZipBytes,
	readZip,
	ZipError,
	type SkippedEntry
} from './zip';

export const NO_TEXT_MESSAGE = 'No extractable text (scanned PDF? OCR it first).';

/** Extract per-page text (1-based pages). */
export async function extractPages(bytes: Uint8Array): Promise<{ page: number; text: string }[]> {
	// pdf.js may transfer/detach the buffer; give it a copy.
	const pdf = await getDocumentProxy(new Uint8Array(bytes));
	try {
		const { text } = await extractText(pdf, { mergePages: false });
		return text.map((t, i) => ({ page: i + 1, text: t ?? '' }));
	} finally {
		await (pdf as unknown as { destroy?: () => Promise<void> }).destroy?.().catch(() => {});
	}
}

export type ZipMode = 'single' | 'split';

/** The upload can't be ingested at all (→ HTTP 400). `skipped` lists a zip's rejected entries. */
export class UploadRejected extends Error {
	readonly status = 400;
	constructor(
		message: string,
		public skipped: SkippedEntry[] = []
	) {
		super(message);
		this.name = 'UploadRejected';
	}
}

/** One submission to create, before anything is written. */
export interface PreparedSubmission {
	filename: string;
	source: EvalDocument['source'];
	sizeBytes: number;
	sha256: string;
	skipped: SkippedEntry[];
	files: { filename: string; archivePath: string | null; bytes: Uint8Array }[];
	/** Fatal archive problem: the submission is created with status 'error' and no files. */
	error: string | null;
}

function zipDisplayName(filename: string): string {
	return filename.replace(/\.zip$/i, '').trim() || 'submission';
}

/** Display names for a submission's files: basenames, falling back to the full path on collisions. */
function displayNames(paths: string[]): string[] {
	const count = new Map<string, number>();
	for (const p of paths)
		count.set(basename(p).toLowerCase(), (count.get(basename(p).toLowerCase()) ?? 0) + 1);
	return paths.map((p) => ((count.get(basename(p).toLowerCase()) ?? 0) > 1 ? p : basename(p)));
}

/**
 * Validate and unpack an upload into the submissions it will create. Synchronous and side-effect
 * free, so a multi-file request can be validated completely before anything is stored.
 * - PDF → one submission with one file.
 * - ZIP, mode 'single' (default) → one submission named after the zip with every PDF (natural path
 *   order); mode 'split' → one submission per PDF (the zip's skipped list goes on the first one).
 * - A corrupt zip / exceeded limit → one submission carrying `error` (stored with status 'error').
 * Throws UploadRejected for a file that is neither PDF nor zip, or a zip without any PDF.
 */
export function prepareUpload(
	filename: string,
	bytes: Uint8Array,
	opts: { zipMode?: ZipMode } = {}
): PreparedSubmission[] {
	const name = filename || 'document.pdf';
	const digest = () => sha256(bytes);
	// Zip magic first: a zip with stored (uncompressed) PDFs contains "%PDF-" near its start.
	const zip = isZipBytes(bytes) || extensionOf(name) === 'zip';
	if (!zip && isPdfBytes(bytes)) {
		return [
			{
				filename: name,
				source: 'pdf',
				sizeBytes: bytes.byteLength,
				sha256: digest(),
				skipped: [],
				files: [{ filename: name, archivePath: null, bytes }],
				error: null
			}
		];
	}
	if (!zip) throw new UploadRejected(`${name} is not a PDF or .zip file`);
	const base = {
		filename: zipDisplayName(name),
		source: 'zip' as const,
		sizeBytes: bytes.byteLength,
		sha256: digest()
	};
	let scan;
	try {
		scan = readZip(bytes);
	} catch (e) {
		if (!(e instanceof ZipError)) throw e;
		return [{ ...base, skipped: [], files: [], error: e.message }];
	}
	if (!scan.pdfs.length) throw new UploadRejected(`${name} contains no PDF files`, scan.skipped);
	if (opts.zipMode === 'split') {
		const names = displayNames(scan.pdfs.map((p) => p.path));
		return scan.pdfs.map((p, i) => ({
			filename: names[i],
			source: 'zip' as const,
			sizeBytes: p.bytes.byteLength,
			sha256: sha256(p.bytes),
			skipped: i === 0 ? scan.skipped : [],
			files: [{ filename: names[i], archivePath: p.path, bytes: p.bytes }],
			error: null
		}));
	}
	const names = displayNames(scan.pdfs.map((p) => p.path));
	return [
		{
			...base,
			skipped: scan.skipped,
			files: scan.pdfs.map((p, i) => ({ filename: names[i], archivePath: p.path, bytes: p.bytes })),
			error: null
		}
	];
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Store one prepared submission: each PDF at uploads/<docId>/<fileId>.pdf, per-file page text, and
 * statuses. A file that fails to parse gets status 'error'; the submission is 'ready' if at least one
 * file parsed, else 'error'. Publishes `document` events (processing, then final). Never throws for
 * bad content.
 */
export async function ingestPrepared(
	rubricId: string,
	s: PreparedSubmission
): Promise<EvalDocument> {
	const id = randomUUID();
	const doc = repo.createDocument({
		id,
		rubricId,
		filename: s.filename,
		source: s.source,
		skipped: s.skipped,
		sizeBytes: s.sizeBytes,
		sha256: s.sha256
	});
	publish(rubricId, { type: 'document', document: doc });
	let final: EvalDocument;
	if (s.error) {
		final = repo.updateDocument(id, { status: 'error', error: s.error });
	} else {
		try {
			mkdirSync(documentUploadDir(id), { recursive: true });
			let pageCount = 0;
			let chars = 0;
			const errors: string[] = [];
			for (const [i, f] of s.files.entries()) {
				const fileId = randomUUID();
				repo.addDocumentFile({
					id: fileId,
					documentId: id,
					filename: f.filename,
					archivePath: f.archivePath,
					order: i,
					sizeBytes: f.bytes.byteLength,
					sha256: sha256(f.bytes)
				});
				try {
					writeFileSync(resolveStoragePath(fileStoragePath(id, fileId)), f.bytes);
					const pages = await extractPages(f.bytes);
					repo.setFilePages(id, fileId, pages);
					const c = pages.reduce((a, p) => a + p.text.trim().length, 0);
					pageCount += pages.length;
					chars += c;
					// Not fatal, but grading a scanned PDF without a text layer is pointless — surface it.
					repo.updateDocumentFile(fileId, {
						pageCount: pages.length,
						status: 'ready',
						error: c === 0 ? NO_TEXT_MESSAGE : null
					});
				} catch (e) {
					errors.push(message(e));
					repo.updateDocumentFile(fileId, { status: 'error', error: message(e) });
				}
			}
			const n = s.files.length;
			if (errors.length === n) {
				final = repo.updateDocument(id, {
					status: 'error',
					error:
						n === 1 ? errors[0] : `None of the ${n} PDFs could be read (first error: ${errors[0]})`
				});
			} else {
				final = repo.updateDocument(id, {
					pageCount,
					status: 'ready',
					error: chars === 0 ? NO_TEXT_MESSAGE : null
				});
			}
		} catch (e) {
			final = repo.updateDocument(id, { status: 'error', error: message(e) });
		}
	}
	publish(rubricId, { type: 'document', document: final });
	return final;
}

/** prepareUpload + ingestPrepared. Throws UploadRejected (→ 400) like prepareUpload. */
export async function ingestUpload(
	rubricId: string,
	filename: string,
	bytes: Uint8Array,
	opts: { zipMode?: ZipMode } = {}
): Promise<EvalDocument[]> {
	const out: EvalDocument[] = [];
	for (const s of prepareUpload(filename, bytes, opts)) out.push(await ingestPrepared(rubricId, s));
	return out;
}

/** Single-PDF ingest (kept for callers/tests that predate zip support). */
export async function ingestPdf(
	rubricId: string,
	filename: string,
	bytes: Uint8Array
): Promise<EvalDocument> {
	const [doc] = await ingestUpload(rubricId, filename, bytes);
	return doc;
}
