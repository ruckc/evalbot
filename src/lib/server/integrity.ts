// Storage of document-integrity results (migration v12) and the judge-facing text derived from them.
// Pure data access on top of db(): no repo import (repo uses this module for summaries and content
// hashes), callers pass the settings they need.
import { randomUUID } from 'node:crypto';
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import {
	displaySafe,
	findingFingerprint,
	judgeText,
	type AcceptedFindings,
	type FlaggedSpan,
	type ScanFinding,
	type ScannedPage,
	type ScanResult
} from '@evalbot/integrity';
import type {
	ActiveContentDetail,
	DocumentFinding,
	DocumentPage,
	EvalDocument,
	FindingReview,
	HiddenTextPolicy,
	IntegritySummary,
	ReviewedFinding
} from '#lib/types';
import { db, tx } from './db';
import { sha256 } from './hash';

type Row = Record<string, SQLOutputValue>;
const all = (sql: string, ...p: SQLInputValue[]) =>
	db()
		.prepare(sql)
		.all(...p);
const one = (sql: string, ...p: SQLInputValue[]) =>
	db()
		.prepare(sql)
		.get(...p);
const run = (sql: string, ...p: SQLInputValue[]) =>
	db()
		.prepare(sql)
		.run(...p);
const str = (v: SQLOutputValue | undefined): string | null =>
	v == null ? null : typeof v === 'string' ? v : String(v);
const now = () => new Date().toISOString();

/** What a scan/name/screen finding needs to be stored. */
export interface StoredFindingInput extends ScanFinding {
	confidence?: number | null;
	category?: string | null;
	span?: { start: number; end: number } | null;
}

/** sha256 of a stored file's bytes ('' when unknown): the file hash in finding fingerprints. */
export function fileHash(fileId: string | null): string {
	if (!fileId) return '';
	return str(one('SELECT sha256 FROM document_files WHERE id = ?', fileId)?.sha256) ?? '';
}

function insertFindings(
	documentId: string,
	fileId: string | null,
	source: 'scan' | 'screen',
	findings: StoredFindingInput[]
): void {
	const ins = db().prepare(
		`INSERT INTO document_findings (id, document_id, file_id, source, ord, page, kind, severity, excerpt, detail,
		 hidden, bbox, confidence, category, span_start, span_end, created_at, fingerprint, active_content)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
	);
	const t = now();
	const hash = findings.some((f) => !f.fingerprint) ? fileHash(fileId) : '';
	findings.forEach((f, i) =>
		ins.run(
			randomUUID(),
			documentId,
			fileId,
			source,
			i,
			f.page,
			f.kind,
			f.severity,
			f.excerpt,
			f.detail,
			f.hidden ? 1 : 0,
			f.bbox ? JSON.stringify(f.bbox) : null,
			f.confidence ?? null,
			f.category ?? null,
			f.span?.start ?? null,
			f.span?.end ?? null,
			t,
			f.fingerprint || findingFingerprint(hash, f),
			f.activeContent ? JSON.stringify(f.activeContent) : null
		)
	);
}

// ---------------------------------------------------------------- file scans

/** Error note stored as an info finding when a file could not be scanned (the scan is non-fatal). */
export function scanFailedFinding(kind: 'pdf' | 'docx', error: string): ScanFinding {
	return {
		page: null,
		// No dedicated kind: the document-level kind of the file type, at info level.
		kind: kind === 'docx' ? 'docx-metadata' : 'pdf-metadata',
		severity: 'info',
		excerpt: '',
		detail: `scan failed: ${error} — the file's text is given to judges as extracted, without integrity checks`,
		hidden: false,
		bbox: null
	};
}

/**
 * Store a file's scan (replacing its previous scan findings; name findings are kept). A failed scan
 * stores the error, no pages, and an info finding "scan failed: …". Returns whether the scanned pages
 * changed (→ screening results for the document no longer apply).
 */
export function storeFileScan(
	documentId: string,
	fileId: string,
	kind: 'pdf' | 'docx',
	result: ScanResult | null,
	error: string | null,
	scannerVersion: string
): { pagesChanged: boolean } {
	return tx(() => {
		const prev = one('SELECT pages FROM file_scans WHERE file_id = ?', fileId);
		const pages = result ? JSON.stringify(result.pages) : null;
		run(
			`DELETE FROM document_findings WHERE file_id = ? AND source = 'scan' AND kind <> 'filename-injection'`,
			fileId
		);
		insertFindings(
			documentId,
			fileId,
			'scan',
			result ? result.findings : [scanFailedFinding(kind, error ?? 'unknown error')]
		);
		run(
			`INSERT INTO file_scans (file_id, document_id, scanner_version, scanned_at, hidden_chars, pages, error)
			 VALUES (?,?,?,?,?,?,?)
			 ON CONFLICT(file_id) DO UPDATE SET scanner_version = excluded.scanner_version, scanned_at = excluded.scanned_at,
			   hidden_chars = excluded.hidden_chars, pages = excluded.pages, error = excluded.error`,
			fileId,
			documentId,
			result?.scannerVersion ?? scannerVersion,
			now(),
			result?.hiddenChars ?? 0,
			pages,
			result ? null : error
		);
		return { pagesChanged: !prev || str(prev.pages) !== pages };
	});
}

/** Files that need a (re)scan: ready files never scanned or scanned by another scanner version. */
export function filesNeedingScan(
	scannerVersion: string
): { documentId: string; fileId: string; kind: 'pdf' | 'docx'; storagePath: string }[] {
	return all(
		`SELECT f.document_id, f.id, f.kind, f.storage_path FROM document_files f
		 LEFT JOIN file_scans s ON s.file_id = f.id
		 WHERE f.status = 'ready' AND (s.file_id IS NULL OR s.scanner_version <> ?)
		 ORDER BY f.document_id, f.ord, f.id`,
		scannerVersion
	).map((r) => ({
		documentId: String(r.document_id),
		fileId: String(r.id),
		kind: r.kind === 'docx' ? 'docx' : 'pdf',
		storagePath: String(r.storage_path)
	}));
}

/** Scanned pages per file of a submission (files without a successful scan are absent). */
export function loadScanPages(documentId: string): Map<string, ScannedPage[]> {
	const out = new Map<string, ScannedPage[]>();
	for (const r of all(
		'SELECT file_id, pages FROM file_scans WHERE document_id = ? AND pages IS NOT NULL',
		documentId
	)) {
		try {
			out.set(String(r.file_id), JSON.parse(String(r.pages)) as ScannedPage[]);
		} catch {
			/* unreadable → treated as unscanned */
		}
	}
	return out;
}

// ---------------------------------------------------------------- names

/**
 * Replace a submission's name findings (kind 'filename-injection', source 'scan'). Each entry's
 * findings are attached to its file; the submission name's to the first file (none → not stored).
 */
export function replaceNameFindings(
	documentId: string,
	entries: { fileId: string; findings: ScanFinding[] }[]
): void {
	tx(() => {
		run(
			`DELETE FROM document_findings WHERE document_id = ? AND source = 'scan' AND kind = 'filename-injection'`,
			documentId
		);
		for (const e of entries)
			if (e.findings.length) insertFindings(documentId, e.fileId, 'scan', e.findings);
	});
}

// ---------------------------------------------------------------- screening

/** Replace a submission's screening findings (source 'screen'). */
export function replaceScreenFindings(
	documentId: string,
	findings: (StoredFindingInput & { fileId: string })[]
): void {
	tx(() => {
		run(`DELETE FROM document_findings WHERE document_id = ? AND source = 'screen'`, documentId);
		const byFile = new Map<string, StoredFindingInput[]>();
		for (const f of findings) byFile.set(f.fileId, [...(byFile.get(f.fileId) ?? []), f]);
		for (const [fileId, list] of byFile) insertFindings(documentId, fileId, 'screen', list);
	});
}

export type ScreeningStatus = EvalDocument['screening']['status'];

export function setScreeningState(
	documentId: string,
	state: {
		status: ScreeningStatus;
		error?: string | null;
		hash?: string | null;
		at?: string | null;
	}
): void {
	const cur = one('SELECT screening_hash FROM documents WHERE id = ?', documentId);
	if (!cur) return;
	run(
		'UPDATE documents SET screening_status = ?, screening_at = ?, screening_error = ?, screening_hash = ? WHERE id = ?',
		state.status,
		state.at === undefined ? now() : state.at,
		state.error ?? null,
		state.hash === undefined ? str(cur.screening_hash) : state.hash,
		documentId
	);
}

/** Screening findings no longer apply (content rescanned / files changed): drop them, status 'none'. */
export function resetScreening(documentId: string): void {
	tx(() => {
		run(`DELETE FROM document_findings WHERE document_id = ? AND source = 'screen'`, documentId);
		run(
			`UPDATE documents SET screening_status = 'none', screening_at = NULL, screening_error = NULL, screening_hash = NULL
			 WHERE id = ? AND screening_status IN ('done', 'error')`,
			documentId
		);
	});
}

/**
 * Hash of what screening reads: every file's sha256 + scanned pages, in file order. A screening
 * result applies only while this is unchanged.
 */
export function screeningInputHash(documentId: string): string {
	const rows = all(
		`SELECT f.id, f.sha256, s.pages FROM document_files f LEFT JOIN file_scans s ON s.file_id = f.id
		 WHERE f.document_id = ? ORDER BY f.ord, f.id`,
		documentId
	);
	return sha256(
		rows.map((r) => `${str(r.id)}\n${str(r.sha256)}\n${sha256(str(r.pages) ?? '')}`).join('\n')
	);
}

/** Screening spans at or above `minConfidence`, per file (judgeText `flagged` coordinates). */
export function flaggedSpans(
	documentId: string,
	minConfidence: number
): Map<string, FlaggedSpan[]> {
	const out = new Map<string, FlaggedSpan[]>();
	for (const r of all(
		`SELECT file_id, page, span_start, span_end, category, fingerprint FROM document_findings
		 WHERE document_id = ? AND source = 'screen' AND span_start IS NOT NULL AND page IS NOT NULL
		   AND COALESCE(confidence, 0) >= ? ORDER BY file_id, page, span_start`,
		documentId,
		minConfidence
	)) {
		const fileId = String(r.file_id);
		const list = out.get(fileId) ?? [];
		list.push({
			page: Number(r.page),
			start: Number(r.span_start),
			end: Number(r.span_end),
			label: str(r.category) ?? undefined,
			fingerprint: str(r.fingerprint) || undefined
		});
		out.set(fileId, list);
	}
	return out;
}

// ---------------------------------------------------------------- reading findings

function rowToFinding(r: Row): ReviewedFinding {
	let bbox: DocumentFinding['bbox'];
	try {
		bbox = r.bbox ? (JSON.parse(String(r.bbox)) as DocumentFinding['bbox']) : null;
	} catch {
		bbox = null;
	}
	let activeContent: ActiveContentDetail | null;
	try {
		activeContent = r.active_content
			? (JSON.parse(String(r.active_content)) as ActiveContentDetail)
			: null;
	} catch {
		activeContent = null;
	}
	const status = str(r.review_status);
	return {
		fingerprint: str(r.fingerprint) ?? '',
		activeContent,
		review:
			status === 'dismissed' || status === 'accepted'
				? {
						status,
						note: str(r.review_note) ?? '',
						reviewedAt: str(r.reviewed_at) ?? ''
					}
				: null,
		id: String(r.id),
		documentId: String(r.document_id),
		fileId: str(r.file_id) ?? '',
		source: r.source === 'screen' ? 'screen' : 'scan',
		confidence: r.confidence == null ? null : Number(r.confidence),
		page: r.page == null ? null : Number(r.page),
		kind: String(r.kind) as DocumentFinding['kind'],
		severity: String(r.severity) as DocumentFinding['severity'],
		excerpt: String(r.excerpt ?? ''),
		detail: String(r.detail ?? ''),
		hidden: Number(r.hidden) === 1,
		bbox
	};
}

/**
 * A submission's findings with their reviews (screening findings below `minConfidence` omitted), by
 * file order, source, severity, ord.
 */
export function listFindings(
	documentId: string,
	opts: { fileId?: string; minConfidence: number }
): ReviewedFinding[] {
	return all(
		`SELECT x.*, r.status AS review_status, r.note AS review_note, r.reviewed_at
		 FROM document_findings x LEFT JOIN document_files f ON f.id = x.file_id
		 LEFT JOIN finding_reviews r ON r.document_id = x.document_id AND r.fingerprint = x.fingerprint
		 WHERE x.document_id = ? AND (? IS NULL OR x.file_id = ?)
		   AND (x.source = 'scan' OR COALESCE(x.confidence, 0) >= ?)
		 ORDER BY COALESCE(f.ord, -1), f.id, x.source, CASE x.severity WHEN 'high' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, x.ord`,
		documentId,
		opts.fileId ?? null,
		opts.fileId ?? null,
		opts.minConfidence
	).map(rowToFinding);
}

/** Integrity summaries of the given submissions (absent = never scanned: no file has a scan row). */
export function integritySummaries(
	documentIds: string[],
	minConfidence: number
): Map<string, IntegritySummary> {
	const out = new Map<string, IntegritySummary>();
	if (!documentIds.length) return out;
	const marks = documentIds.map(() => '?').join(',');
	for (const r of all(
		`SELECT document_id, SUM(hidden_chars) AS hc, MAX(scanned_at) AS at, MIN(scanner_version) AS v
		 FROM file_scans WHERE document_id IN (${marks}) GROUP BY document_id`,
		...documentIds
	)) {
		const id = String(r.document_id);
		out.set(id, {
			documentId: id,
			findings: 0,
			high: 0,
			warning: 0,
			info: 0,
			hiddenChars: Number(r.hc ?? 0),
			scannedAt: str(r.at),
			scannerVersion: str(r.v)
		});
	}
	const withReviews = new Set<string>();
	for (const r of all(
		`SELECT x.document_id, x.severity, rv.status, COUNT(*) AS n FROM document_findings x
		 LEFT JOIN finding_reviews rv ON rv.document_id = x.document_id AND rv.fingerprint = x.fingerprint
		 WHERE x.document_id IN (${marks}) AND (x.source = 'scan' OR COALESCE(x.confidence, 0) >= ?)
		 GROUP BY x.document_id, x.severity, rv.status`,
		...documentIds,
		minConfidence
	)) {
		const s = out.get(String(r.document_id));
		if (!s) continue; // name findings before any file scan: summary still null
		const n = Number(r.n);
		s.reviewed ??= { accepted: 0, dismissed: 0 };
		if (r.status === 'accepted' || r.status === 'dismissed') {
			s.reviewed[r.status] += n;
			withReviews.add(s.documentId);
			continue;
		}
		s.findings += n;
		if (r.severity === 'high') s.high += n;
		else if (r.severity === 'warning') s.warning += n;
		else s.info += n;
	}
	for (const s of out.values()) {
		s.reviewed ??= { accepted: 0, dismissed: 0 };
		if (withReviews.has(s.documentId))
			s.hiddenChars = Math.max(0, s.hiddenChars - reviewedHiddenChars(s.documentId));
	}
	return out;
}

/**
 * Characters of hidden text whose findings were reviewed (dismissed or accepted): hidden segments of
 * the stored scans whose segment finding (kind, page, display-safe text) has a reviewed fingerprint.
 * Smuggled Unicode tag characters are not attributed to findings and always stay counted.
 */
function reviewedHiddenChars(documentId: string): number {
	const reviewed = new Set(
		all('SELECT fingerprint FROM finding_reviews WHERE document_id = ?', documentId).map((r) =>
			String(r.fingerprint)
		)
	);
	if (!reviewed.size) return 0;
	let n = 0;
	for (const [fileId, pages] of loadScanPages(documentId)) {
		const hash = fileHash(fileId);
		for (const p of pages)
			for (const seg of p.hiddenSegments) {
				const fp = findingFingerprint(hash, {
					kind: seg.kind,
					page: p.page,
					excerpt: displaySafe(seg.text)
				});
				if (reviewed.has(fp)) n += seg.text.trim().length;
			}
	}
	return n;
}

// ---------------------------------------------------------------- reviews

/** Distinct fingerprints of a submission's findings (any source). */
export function documentFingerprints(documentId: string): Set<string> {
	return new Set(
		all(
			`SELECT DISTINCT fingerprint FROM document_findings WHERE document_id = ? AND fingerprint <> ''`,
			documentId
		).map((r) => String(r.fingerprint))
	);
}

/**
 * Record a review decision for fingerprints of a submission ('open' removes the reviews). Reviews are
 * keyed by fingerprint, so they survive rescans and apply to identical findings found again.
 */
export function setFindingReviews(
	documentId: string,
	fingerprints: string[],
	status: FindingReview['status'] | 'open',
	note = ''
): void {
	tx(() => {
		if (status === 'open') {
			const del = db().prepare(
				'DELETE FROM finding_reviews WHERE document_id = ? AND fingerprint = ?'
			);
			for (const fp of fingerprints) del.run(documentId, fp);
			return;
		}
		const up = db().prepare(
			`INSERT INTO finding_reviews (document_id, fingerprint, status, note, reviewed_at) VALUES (?,?,?,?,?)
			 ON CONFLICT(document_id, fingerprint) DO UPDATE SET status = excluded.status, note = excluded.note,
			   reviewed_at = excluded.reviewed_at`
		);
		const t = now();
		for (const fp of fingerprints) up.run(documentId, fp, status, note, t);
	});
}

/** documents.screening_* columns → EvalDocument.screening. */
export function screeningOf(r: Row): EvalDocument['screening'] {
	const s = String(r.screening_status ?? 'none');
	return {
		status: (['queued', 'running', 'done', 'error'].includes(s) ? s : 'none') as ScreeningStatus,
		at: str(r.screening_at),
		error: str(r.screening_error)
	};
}

// ---------------------------------------------------------------- judge-facing text

export interface JudgeView {
	/** Pages as judges get them (raw text for unscanned files). */
	pages: DocumentPage[];
	/** Scanned pages per file (files with a successful scan). */
	scans: Map<string, ScannedPage[]>;
	/** Screening spans at or above minConfidence per file (incl. accepted ones; see `accepted`). */
	flagged: Map<string, FlaggedSpan[]>;
	/** Reviewer-accepted findings per scanned file (their text is given to judges as ordinary text). */
	accepted: Map<string, AcceptedFindings>;
	/** Whether any page differs from the raw extracted text. */
	differs: boolean;
}

/** Fingerprints of a submission's findings that a reviewer accepted. */
export function acceptedFingerprints(documentId: string): Set<string> {
	return new Set(
		all(
			`SELECT fingerprint FROM finding_reviews WHERE document_id = ? AND status = 'accepted'`,
			documentId
		).map((r) => String(r.fingerprint))
	);
}

/**
 * Judge-facing pages of a submission: per scanned file, `judgeText(scan pages, policy, flagged,
 * accepted)`; unscanned (or failed-scan) files, and pages missing from a scan, keep the raw extracted
 * text. Accepted findings (reviews with status 'accepted') put their hidden text back as ordinary text
 * and lift their screening flag; dismissed findings change nothing here.
 */
export function judgeView(
	documentId: string,
	raw: DocumentPage[],
	policy: HiddenTextPolicy,
	minConfidence: number
): JudgeView {
	const scans = loadScanPages(documentId);
	const flagged = flaggedSpans(documentId, minConfidence);
	const fingerprints = acceptedFingerprints(documentId);
	const accepted = new Map<string, AcceptedFindings>();
	const byFile = new Map<string, Map<number, string>>();
	for (const [fileId, pages] of scans) {
		const acc = fingerprints.size ? { fileHash: fileHash(fileId), fingerprints } : null;
		if (acc) accepted.set(fileId, acc);
		const texts = judgeText(pages, policy, flagged.get(fileId) ?? [], acc);
		byFile.set(fileId, new Map(pages.map((p, i) => [p.page, texts[i]])));
	}
	let differs = false;
	const pages = raw.map((p) => {
		const t = byFile.get(p.fileId)?.get(p.page);
		if (t === undefined || t === p.text) return p;
		differs = true;
		return { ...p, text: t };
	});
	return { pages, scans, flagged, accepted, differs };
}

/** Digest of the judge-facing text when it differs from the raw text, else null. */
export function judgeTextDigest(
	documentId: string,
	raw: DocumentPage[],
	policy: HiddenTextPolicy,
	minConfidence: number
): string | null {
	const v = judgeView(documentId, raw, policy, minConfidence);
	if (!v.differs) return null;
	return sha256(v.pages.map((p) => `${p.fileId}\u0000${p.page}\u0000${p.text}`).join('\u0001'));
}
