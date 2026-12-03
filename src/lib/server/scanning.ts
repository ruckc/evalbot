// Integrity scanning of submissions: per-file scans (run with extraction in the parse workers during
// ingest, or on their own for rescans), file-name checks, the startup/background rescan of files never
// scanned or scanned by an older SCANNER_VERSION, and invalidating screening when content changes.
import { readFile } from 'node:fs/promises';
import { SCANNER_VERSION, scanName, withFingerprints, type ScanResult } from '@evalbot/integrity';
import type { DocumentFile, EvalDocument } from '#lib/types';
import { publish } from './events';
import * as integrity from './integrity';
import { parseFile } from './parse';
import * as repo from './repo';

/** Store one file's scan (or its failure). Returns whether the scanned pages changed. */
export function recordScan(
	documentId: string,
	file: Pick<DocumentFile, 'id' | 'kind'>,
	scan: ScanResult | null,
	scanError: string | null
): boolean {
	return integrity.storeFileScan(
		documentId,
		file.id,
		file.kind,
		scan,
		scan ? null : (scanError ?? 'unknown error'),
		SCANNER_VERSION
	).pagesChanged;
}

/**
 * Re-check the submission name and every file name / archive path (scanName). Findings are attached
 * to their file; the submission name's to the first file (when it differs from that file's name).
 */
export function refreshNameFindings(documentId: string): void {
	const doc = repo.getDocument(documentId);
	if (!doc) return;
	const entries: { fileId: string; findings: ReturnType<typeof scanName> }[] = [];
	// Fingerprinted with the file's content hash, like the file's scan findings.
	const named = (f: DocumentFile, name: string, label: string) =>
		withFingerprints(scanName(name, label), f.sha256);
	const first = doc.files[0];
	if (first && doc.filename !== first.filename)
		entries.push({ fileId: first.id, findings: named(first, doc.filename, 'Submission name') });
	for (const f of doc.files) {
		const label = f.archivePath ? 'Archive path' : 'File name';
		entries.push({ fileId: f.id, findings: named(f, f.archivePath ?? f.filename, label) });
	}
	integrity.replaceNameFindings(documentId, entries);
}

/**
 * The submission's content changed (files added/removed/reprocessed, or rescanned with different
 * pages): screening results no longer apply, the content hash is recomputed and, with
 * `integrity.screening.autoOnUpload`, a new screening job is queued. Returns the updated document.
 */
export async function contentChanged(
	documentId: string,
	opts: { screeningInvalid: boolean; autoScreen: boolean }
): Promise<EvalDocument | undefined> {
	if (opts.screeningInvalid) integrity.resetScreening(documentId);
	repo.refreshContentHash(documentId);
	const doc = repo.getDocument(documentId);
	if (doc && opts.autoScreen && doc.status === 'ready') {
		const s = repo.getSettings().integrity.screening;
		if (s.enabled && s.autoOnUpload) {
			try {
				const { enqueueScreening } = await import('./engine/screening');
				enqueueScreening(doc.rubricId, [doc.id]);
			} catch (e) {
				console.error('[screen] could not queue screening for', documentId, e);
			}
		}
	}
	return repo.getDocument(documentId);
}

/**
 * Rescan every ready file of a submission (text extraction unchanged). Publishes the document.
 * Grades go stale only when the judge-facing text changes (content hash).
 */
export async function rescanDocument(documentId: string): Promise<EvalDocument> {
	const doc = repo.getDocument(documentId);
	if (!doc) throw new repo.RepoError('Document not found', 404);
	let changed = false;
	for (const f of doc.files) {
		if (f.status !== 'ready') continue;
		changed = (await scanStoredFile(doc.id, f)) || changed;
	}
	refreshNameFindings(doc.id);
	const out = (await contentChanged(doc.id, { screeningInvalid: changed, autoScreen: changed }))!;
	publish(out.rubricId, { type: 'document', document: out });
	return out;
}

/** Scan one stored file (no extraction). Returns whether its scanned pages changed. */
async function scanStoredFile(
	documentId: string,
	f: Pick<DocumentFile, 'id' | 'kind'>
): Promise<boolean> {
	const stored = repo.getDocumentFile(documentId, f.id);
	if (!stored) return false;
	let bytes: Uint8Array;
	try {
		bytes = new Uint8Array(await readFile(stored.path));
	} catch {
		return recordScan(documentId, f, null, 'the stored file is missing');
	}
	const out = await parseFile(f.kind, bytes, { extract: false, scan: true });
	return recordScan(documentId, f, out.scan, out.scanError);
}

// ---------------------------------------------------------------- background rescan

const STATE = Symbol.for('evalbot.rescan');
type G = typeof globalThis & { [STATE]?: { running: boolean } };

/** Pause between files of the background rescan (ms), so it never monopolizes the parse workers. */
export const RESCAN_PAUSE_MS = 200;

/**
 * Scan every ready file that was never scanned or was scanned by another SCANNER_VERSION, one file at
 * a time (low priority, in the background). Per submission: names re-checked, content hash refreshed,
 * screening reset when the pages changed, `document` event published. Returns the number of files.
 */
export async function rescanOutdated(pauseMs = RESCAN_PAUSE_MS): Promise<number> {
	const g = globalThis as G;
	const state = (g[STATE] ??= { running: false });
	if (state.running) return 0;
	state.running = true;
	let n = 0;
	try {
		const files = integrity.filesNeedingScan(SCANNER_VERSION);
		if (files.length) console.log(`[integrity] scanning ${files.length} files in the background`);
		const byDoc = new Map<string, typeof files>();
		for (const f of files) byDoc.set(f.documentId, [...(byDoc.get(f.documentId) ?? []), f]);
		for (const [docId, list] of byDoc) {
			let changed = false;
			for (const f of list) {
				try {
					changed = (await scanStoredFile(docId, { id: f.fileId, kind: f.kind })) || changed;
					n++;
				} catch (e) {
					console.error('[integrity] rescan failed for file', f.fileId, e);
				}
				if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
			}
			try {
				if (!repo.getDocument(docId)) continue;
				refreshNameFindings(docId);
				const doc = await contentChanged(docId, { screeningInvalid: changed, autoScreen: false });
				if (doc) publish(doc.rubricId, { type: 'document', document: doc });
			} catch (e) {
				console.error('[integrity] rescan bookkeeping failed for', docId, e);
			}
		}
		if (n) console.log(`[integrity] background scan done (${n} files)`);
	} finally {
		state.running = false;
	}
	return n;
}

/** Once per process (hooks init): start the background rescan shortly after startup. */
export function startBackgroundRescan(delayMs = 3000): void {
	const g = globalThis as G & { [k: symbol]: unknown };
	const once = Symbol.for('evalbot.rescan.started');
	if (g[once]) return;
	g[once] = true;
	const t = setTimeout(() => {
		void rescanOutdated().catch((e) => console.error('[integrity] background scan failed', e));
	}, delayMs);
	t.unref?.();
}
