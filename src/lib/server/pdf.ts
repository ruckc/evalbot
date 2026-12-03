// Submission ingest: PDFs, Word (.docx) files and .zip archives of them; reprocessing a retained
// archive; adding/removing files of an existing submission.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extractPdfPages } from '@evalbot/integrity';
import type { DocumentFile, EvalDocument } from '#lib/types';
import { documentUploadDir, fileStoragePath, resolveStoragePath, sourceStoragePath } from './db';
import { sha256 } from './hash';
import * as repo from './repo';
import { publish } from './events';
import { parseFile } from './parse';
import { contentChanged, recordScan, refreshNameFindings } from './scanning';
import {
	basename,
	DOCM_REASON,
	ENCRYPTED_DOCX_REASON,
	extensionOf,
	type IngestKind,
	isPdfBytes,
	isZipBytes,
	LEGACY_DOC_REASON,
	readZip,
	sniffWord,
	ZipError,
	type SkippedEntry,
	type ZipScan
} from './zip';

export const NO_TEXT_MESSAGE = 'No extractable text (scanned PDF? OCR it first).';
export const DOCX_NO_TEXT_MESSAGE = 'No extractable text (the Word document looks empty).';

/** Extract per-page text (1-based pages), in-process (ingest uses the parse workers, see ./parse). */
export function extractPages(bytes: Uint8Array): Promise<{ page: number; text: string }[]> {
	return extractPdfPages(bytes);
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

/** One file to store in a submission. */
export interface PreparedFile {
	filename: string;
	archivePath: string | null;
	kind: IngestKind;
	bytes: Uint8Array;
}

/** The original archive of a zip upload; shared by the submissions of a 'split' upload. */
export interface PreparedArchive {
	bytes: Uint8Array;
	/** Set once stored (relative to the data dir), so split siblings reference the same file. */
	storedPath?: string;
}

/** One submission to create, before anything is written. */
export interface PreparedSubmission {
	filename: string;
	source: EvalDocument['source'];
	sizeBytes: number;
	sha256: string;
	skipped: SkippedEntry[];
	files: PreparedFile[];
	/** Retained as `uploads/<docId>/source.zip` (zip uploads) so skipped entries can be reprocessed. */
	archive?: PreparedArchive;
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

/** `name`, or "name (2).ext", "name (3).ext"… — unique (case-insensitively) among `taken`. */
function uniqueName(name: string, taken: Set<string>): string {
	let out = name;
	const dot = name.lastIndexOf('.');
	const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
	for (let i = 2; taken.has(out.toLowerCase()); i++) out = `${stem} (${i})${ext}`;
	taken.add(out.toLowerCase());
	return out;
}

/** What a single uploaded file is. Word problems (macro-enabled, encrypted, legacy) are rejections. */
export function classifyUpload(name: string, bytes: Uint8Array): 'pdf' | 'docx' | 'zip' {
	const ext = extensionOf(name);
	const word = sniffWord(bytes);
	if (word === 'docx') return 'docx';
	if (word === 'docm') throw new UploadRejected(`${name}: ${DOCM_REASON}`);
	if (word === 'encrypted') throw new UploadRejected(`${name}: ${ENCRYPTED_DOCX_REASON}`);
	if (word === 'legacy-doc') throw new UploadRejected(`${name}: ${LEGACY_DOC_REASON}`);
	// Zip magic before PDF: a zip with stored (uncompressed) PDFs contains "%PDF-" near its start.
	if (isZipBytes(bytes) || ext === 'zip') {
		if (ext === 'docx') throw new UploadRejected(`${name} is not a valid Word (.docx) document`);
		return 'zip';
	}
	if (isPdfBytes(bytes)) return 'pdf';
	if (ext === 'doc') throw new UploadRejected(`${name}: ${LEGACY_DOC_REASON}`);
	throw new UploadRejected(`${name} is not a PDF, Word (.docx) or .zip file`);
}

function scanZip(bytes: Uint8Array): ZipScan {
	return readZip(bytes);
}

/**
 * Validate and unpack an upload into the submissions it will create. Synchronous and side-effect
 * free, so a multi-file request can be validated completely before anything is stored.
 * - PDF or .docx → one submission with one file (source 'pdf' = a single direct upload).
 * - ZIP, mode 'single' (default) → one submission named after the zip with every PDF/.docx (natural
 *   path order); mode 'split' → one submission per file (the zip's skipped list goes on the first).
 *   The zip itself is retained (`archive`) for reprocessing.
 * - A corrupt zip / exceeded limit → one submission carrying `error` (stored with status 'error').
 * Throws UploadRejected for a file that is not a PDF/.docx/zip, a rejected Word file (macro-enabled,
 * password-protected, legacy .doc), or a zip without any PDF/.docx.
 */
export function prepareUpload(
	filename: string,
	bytes: Uint8Array,
	opts: { zipMode?: ZipMode } = {}
): PreparedSubmission[] {
	const name = filename || 'document.pdf';
	const digest = () => sha256(bytes);
	const kind = classifyUpload(name, bytes);
	if (kind !== 'zip') {
		return [
			{
				filename: name,
				source: 'pdf',
				sizeBytes: bytes.byteLength,
				sha256: digest(),
				skipped: [],
				files: [{ filename: name, archivePath: null, kind, bytes }],
				error: null
			}
		];
	}
	const archive: PreparedArchive = { bytes };
	const base = {
		filename: zipDisplayName(name),
		source: 'zip' as const,
		sizeBytes: bytes.byteLength,
		sha256: digest()
	};
	let scan;
	try {
		scan = scanZip(bytes);
	} catch (e) {
		if (!(e instanceof ZipError)) throw e;
		return [{ ...base, skipped: [], files: [], archive, error: e.message }];
	}
	if (!scan.pdfs.length)
		throw new UploadRejected(`${name} contains no PDF or Word (.docx) files`, scan.skipped);
	const names = displayNames(scan.pdfs.map((p) => p.path));
	if (opts.zipMode === 'split') {
		return scan.pdfs.map((p, i) => ({
			filename: names[i],
			source: 'zip' as const,
			sizeBytes: p.bytes.byteLength,
			sha256: sha256(p.bytes),
			skipped: i === 0 ? scan.skipped : [],
			files: [{ filename: names[i], archivePath: p.path, kind: p.kind, bytes: p.bytes }],
			archive,
			error: null
		}));
	}
	return [
		{
			...base,
			skipped: scan.skipped,
			files: scan.pdfs.map((p, i) => ({
				filename: names[i],
				archivePath: p.path,
				kind: p.kind,
				bytes: p.bytes
			})),
			archive,
			error: null
		}
	];
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Store files in an existing submission (orders `startOrder`, `startOrder + 1`, …): each at
 * uploads/<docId>/<fileId>.<pdf|docx>, with its per-page text and its integrity scan (both in a parse
 * worker, under the parse limits — see ./parse). A file that fails to parse or exceeds a limit gets
 * status 'error' (with the reason); a failed scan is non-fatal (info finding "scan failed: …").
 * Never throws for bad content. Returns the stored files.
 */
export async function ingestFiles(
	documentId: string,
	files: PreparedFile[],
	startOrder: number
): Promise<DocumentFile[]> {
	mkdirSync(documentUploadDir(documentId), { recursive: true });
	const ids: string[] = [];
	for (const [i, f] of files.entries()) {
		const fileId = randomUUID();
		ids.push(fileId);
		repo.addDocumentFile({
			id: fileId,
			documentId,
			filename: f.filename,
			archivePath: f.archivePath,
			order: startOrder + i,
			kind: f.kind,
			pageBasis: f.kind === 'pdf' ? 'pdf' : 'estimated',
			sizeBytes: f.bytes.byteLength,
			sha256: sha256(f.bytes)
		});
		try {
			writeFileSync(resolveStoragePath(fileStoragePath(documentId, fileId, f.kind)), f.bytes);
			const parsed = await parseFile(f.kind, f.bytes, { extract: true, scan: true });
			if (!parsed.text) throw new Error(parsed.textError ?? 'Could not be read');
			const { pages, pageBasis } = parsed.text;
			repo.setFilePages(documentId, fileId, pages);
			recordScan(documentId, { id: fileId, kind: f.kind }, parsed.scan, parsed.scanError);
			const chars = pages.reduce((a, p) => a + p.text.trim().length, 0);
			// Not fatal, but grading a file without text is pointless — surface it.
			repo.updateDocumentFile(fileId, {
				pageCount: pages.length,
				pageBasis,
				status: 'ready',
				error: chars === 0 ? (f.kind === 'docx' ? DOCX_NO_TEXT_MESSAGE : NO_TEXT_MESSAGE) : null
			});
		} catch (e) {
			repo.updateDocumentFile(fileId, { status: 'error', error: message(e) });
		}
	}
	const wanted = new Set(ids);
	return repo.listDocumentFiles(documentId).filter((f) => wanted.has(f.id));
}

/**
 * Recompute a submission's pageCount, status and error from its files (and refresh its contentHash):
 * 'ready' if any file parsed (error = no-text note when there is no text at all), else 'error'.
 */
export function finalizeDocument(id: string): EvalDocument {
	refreshNameFindings(id);
	repo.refreshContentHash(id);
	const files = repo.listDocumentFiles(id);
	if (!files.length) return repo.getDocument(id)!;
	const ready = files.filter((f) => f.status === 'ready');
	if (!ready.length) {
		const n = files.length;
		const what = files.every((f) => f.kind === 'pdf') ? 'PDFs' : 'files';
		return repo.updateDocument(id, {
			pageCount: 0,
			status: 'error',
			error:
				n === 1
					? (files[0].error ?? 'Could not be read')
					: `None of the ${n} ${what} could be read (first error: ${files[0].error})`
		});
	}
	const noText = repo.documentTextChars(id) === 0;
	return repo.updateDocument(id, {
		pageCount: ready.reduce((a, f) => a + f.pageCount, 0),
		status: 'ready',
		error: noText
			? ready.every((f) => f.kind === 'docx')
				? DOCX_NO_TEXT_MESSAGE
				: NO_TEXT_MESSAGE
			: null
	});
}

/**
 * Store one prepared submission: the retained archive (zip uploads; split siblings share the first
 * one's `uploads/<docId>/source.zip`), each file, per-file page text, and statuses. A file that fails
 * to parse gets status 'error'; the submission is 'ready' if at least one file parsed, else 'error'.
 * Publishes `document` events (processing, then final). Never throws for bad content.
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
	try {
		if (s.archive) {
			if (!s.archive.storedPath) {
				mkdirSync(documentUploadDir(id), { recursive: true });
				writeFileSync(resolveStoragePath(sourceStoragePath(id)), s.archive.bytes);
				s.archive.storedPath = sourceStoragePath(id);
			}
			repo.setDocumentSource(id, s.archive.storedPath);
		}
		if (s.error) {
			final = repo.updateDocument(id, { status: 'error', error: s.error });
		} else {
			await ingestFiles(id, s.files, 0);
			final = finalizeDocument(id);
			final = (await contentChanged(id, { screeningInvalid: true, autoScreen: true })) ?? final;
		}
	} catch (e) {
		final = repo.updateDocument(id, { status: 'error', error: message(e) });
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

// ---------------------------------------------------------------- changing a submission's files

/** One change at a time per submission (reprocess / add / delete). */
const busy = new Set<string>();

async function exclusive<T>(id: string, fn: () => Promise<T> | T): Promise<T> {
	if (busy.has(id))
		throw new repo.RepoError('This submission is already being updated; try again shortly', 409);
	busy.add(id);
	try {
		return await fn();
	} finally {
		busy.delete(id);
	}
}

function requireDocument(id: string): EvalDocument {
	const d = repo.getDocument(id);
	if (!d) throw new repo.RepoError('Document not found', 404);
	return d;
}

const nextOrder = (doc: EvalDocument) => doc.files.reduce((m, f) => Math.max(m, f.order + 1), 0);

/** Drop files whose bytes are already in the submission (or earlier in the batch). */
function dropDuplicates(
	doc: EvalDocument,
	files: PreparedFile[]
): { keep: PreparedFile[]; skipped: SkippedEntry[] } {
	const bySha = new Map(doc.files.map((f) => [f.sha256, f.filename]));
	const keep: PreparedFile[] = [];
	const skipped: SkippedEntry[] = [];
	for (const f of files) {
		const sha = sha256(f.bytes);
		const existing = bySha.get(sha);
		if (existing != null) {
			skipped.push({
				path: f.archivePath ?? f.filename,
				reason: `duplicate: same content as "${existing}" already in this submission`
			});
			continue;
		}
		bySha.set(sha, f.filename);
		keep.push(f);
	}
	return { keep, skipped };
}

/** Make display names unique within the submission (evidence cites files by name). */
function withUniqueNames(doc: EvalDocument, files: PreparedFile[]): PreparedFile[] {
	const taken = new Set(doc.files.map((f) => f.filename.toLowerCase()));
	return files.map((f) => ({ ...f, filename: uniqueName(f.filename, taken) }));
}

export interface ReprocessResult {
	document: EvalDocument;
	added: DocumentFile[];
	stillSkipped: number;
}

/**
 * Re-scan a submission's retained archive and ingest the entries that are supported now and not
 * already present (matched by archive path), appended after the existing files. For a submission of
 * a zip uploaded in 'split' mode (archive shared with siblings; recognized by its sha256 differing
 * from the archive's) only entries in its own skipped list are candidates, and entries present in any
 * sibling count as present. The skipped list is rewritten with
 * the current reasons (ingested entries removed). 409 when no archive was kept. Grades are kept and go
 * stale by the content hash.
 */
export function reprocessDocument(id: string): Promise<ReprocessResult> {
	return exclusive(id, async () => {
		const doc = requireDocument(id);
		const src = repo.getDocumentSourcePath(id);
		if (!src)
			throw new repo.RepoError(
				"The original archive wasn't kept for this submission; add the skipped files with Add files",
				409
			);
		const zipBytes = new Uint8Array(readFileSync(src));
		let scan: ZipScan;
		try {
			scan = scanZip(zipBytes);
		} catch (e) {
			if (e instanceof ZipError) throw new repo.RepoError(e.message, 400);
			throw e;
		}
		const siblings = repo.documentsSharingSource(id);
		// A 'split' submission records its own file's sha256, not the archive's (also once its
		// siblings are gone): it only takes entries from its own skipped list.
		const shared = siblings.length > 0 || doc.sha256 !== sha256(zipBytes);
		const present = new Set<string>();
		for (const f of doc.files) if (f.archivePath) present.add(f.archivePath);
		for (const sid of siblings)
			for (const f of repo.listDocumentFiles(sid)) if (f.archivePath) present.add(f.archivePath);
		const wasSkipped = new Set(doc.skipped.map((s) => s.path));
		const candidates = scan.pdfs.filter(
			(e) => !present.has(e.path) && (!shared || wasSkipped.has(e.path))
		);
		const names = displayNames(candidates.map((e) => e.path));
		// scan.pdfs is in natural path order already.
		const prepared = candidates.map((e, i) => ({
			filename: names[i],
			archivePath: e.path,
			kind: e.kind,
			bytes: e.bytes
		}));
		const { keep, skipped: dupes } = dropDuplicates(doc, prepared);
		const added = await ingestFiles(id, withUniqueNames(doc, keep), nextOrder(doc));

		const addedPaths = new Set(added.map((f) => f.archivePath));
		const current = new Map([...scan.skipped, ...dupes].map((s) => [s.path, s.reason]));
		let skipped: SkippedEntry[];
		if (shared) {
			skipped = doc.skipped
				.filter((s) => !addedPaths.has(s.path))
				.map((s) => ({ path: s.path, reason: current.get(s.path) ?? s.reason }));
		} else {
			skipped = [...scan.skipped, ...dupes].filter(
				(s) => !addedPaths.has(s.path) && !present.has(s.path)
			);
		}
		repo.updateDocument(id, { skipped });
		let document = finalizeDocument(id);
		if (added.length)
			document =
				(await contentChanged(id, { screeningInvalid: true, autoScreen: true })) ?? document;
		publish(document.rubricId, { type: 'document', document });
		return { document, added, stillSkipped: skipped.length };
	});
}

/** Files to add from one upload (PDF/.docx → itself; zip → its supported entries). */
export interface PreparedAddition {
	files: PreparedFile[];
	skipped: SkippedEntry[];
}

/**
 * Validate one upload for "add files" (sync, no side effects). Throws UploadRejected for anything
 * that is not a PDF/.docx/zip, for a rejected Word file, an unreadable zip or a zip without
 * PDF/.docx files.
 */
export function prepareAddition(filename: string, bytes: Uint8Array): PreparedAddition {
	const name = filename || 'document.pdf';
	const kind = classifyUpload(name, bytes);
	if (kind !== 'zip')
		return { files: [{ filename: name, archivePath: null, kind, bytes }], skipped: [] };
	let scan: ZipScan;
	try {
		scan = scanZip(bytes);
	} catch (e) {
		if (e instanceof ZipError) throw new UploadRejected(`${name}: ${e.message}`);
		throw e;
	}
	if (!scan.pdfs.length)
		throw new UploadRejected(`${name} contains no PDF or Word (.docx) files`, scan.skipped);
	const names = displayNames(scan.pdfs.map((p) => p.path));
	return {
		files: scan.pdfs.map((p, i) => ({
			filename: names[i],
			archivePath: p.path,
			kind: p.kind,
			bytes: p.bytes
		})),
		skipped: scan.skipped
	};
}

export interface AddFilesResult {
	document: EvalDocument;
	added: DocumentFile[];
	/** Not added: duplicates of files already in the submission, and a zip's skipped entries. */
	skipped: SkippedEntry[];
}

/**
 * Append files to a submission (after the existing ones, in upload order). A file whose bytes are
 * already in the submission is skipped with a reason. Grades are kept and go stale by content hash.
 */
export function addFilesToDocument(
	id: string,
	additions: PreparedAddition[]
): Promise<AddFilesResult> {
	return exclusive(id, async () => {
		const doc = requireDocument(id);
		const { keep, skipped: dupes } = dropDuplicates(
			doc,
			additions.flatMap((a) => a.files)
		);
		const added = await ingestFiles(id, withUniqueNames(doc, keep), nextOrder(doc));
		let document = finalizeDocument(id);
		if (added.length)
			document =
				(await contentChanged(id, { screeningInvalid: true, autoScreen: true })) ?? document;
		publish(document.rubricId, { type: 'document', document });
		return { document, added, skipped: [...additions.flatMap((a) => a.skipped), ...dupes] };
	});
}

/** Remove one file (not the last: 409). Grades are kept and go stale by content hash. */
export function deleteFileFromDocument(id: string, fileId: string): Promise<EvalDocument> {
	return exclusive(id, async () => {
		requireDocument(id);
		repo.deleteDocumentFile(id, fileId);
		let document = finalizeDocument(id);
		document =
			(await contentChanged(id, { screeningInvalid: true, autoScreen: false })) ?? document;
		publish(document.rubricId, { type: 'document', document });
		return document;
	});
}
