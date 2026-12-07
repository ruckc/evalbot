import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { findingFingerprint } from '@evalbot/integrity';
import type { FindingKind, ProviderKind } from '#lib/types';
import { DEFAULT_PERSONA } from '#lib/personas';
import { DEFAULT_ASSISTANT } from '#lib/assistant';
import { judgeConfigHash } from './hash';

/** Root data directory (`data/`, override with EVALBOT_DATA_DIR). */
export function dataDir(): string {
	return resolve(process.env.EVALBOT_DATA_DIR || 'data');
}

export function uploadsDir(): string {
	return join(dataDir(), 'uploads');
}

/** Legacy (≤ v4) location of a document's single PDF. New files live under `uploads/<docId>/`. */
export function uploadPath(documentId: string): string {
	return join(uploadsDir(), `${documentId}.pdf`);
}

/** Directory holding a submission's PDFs (`uploads/<docId>/`). */
export function documentUploadDir(documentId: string): string {
	return join(uploadsDir(), documentId);
}

/** Storage path (relative to the data dir, '/'-separated) for a new file of a submission. */
export function fileStoragePath(
	documentId: string,
	fileId: string,
	ext: 'pdf' | 'docx' = 'pdf'
): string {
	return `uploads/${documentId}/${fileId}.${ext}`;
}

/** Storage path (relative to the data dir) of the retained original archive of a submission. */
export function sourceStoragePath(documentId: string): string {
	return `uploads/${documentId}/source.zip`;
}

/** Absolute path for a stored `storage_path`; refuses anything that escapes the data dir. */
export function resolveStoragePath(storagePath: string): string {
	const root = dataDir();
	const abs = resolve(root, storagePath);
	if (abs !== root && !abs.startsWith(root + sep)) throw new Error('Invalid storage path');
	return abs;
}

type Migration = string | ((d: DatabaseSync) => void);

const KIND_LABELS: Record<string, string> = {
	anthropic: 'Anthropic',
	openai: 'OpenAI',
	gemini: 'Google Gemini',
	'openai-compatible': 'Local'
};

function hostOf(url: string | null): string | null {
	if (!url) return null;
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}

/**
 * v2: providers become first-class. One provider is created per distinct (kind, baseUrl, apiKey)
 * of the existing judges, exposing the models those judges use; judges then reference it via
 * provider_id and lose their own provider/base_url/api_key columns.
 */
function migrateV2(d: DatabaseSync): void {
	d.exec(`
	CREATE TABLE providers (
		id TEXT PRIMARY KEY,
		label TEXT NOT NULL,
		kind TEXT NOT NULL,
		base_url TEXT,
		api_key TEXT,
		available_models TEXT NOT NULL DEFAULT '[]',
		exposed_models TEXT NOT NULL DEFAULT '[]',
		status TEXT NOT NULL DEFAULT 'unknown',
		last_error TEXT,
		models_fetched_at TEXT,
		created_at TEXT NOT NULL
	);
	ALTER TABLE judges ADD COLUMN provider_id TEXT REFERENCES providers(id) ON DELETE RESTRICT;
	`);
	type Old = {
		id: string;
		provider: string;
		model: string;
		base_url: string | null;
		api_key: string | null;
		created_at: string;
	};
	const judges = d
		.prepare(
			'SELECT id, provider, model, base_url, api_key, created_at FROM judges ORDER BY created_at'
		)
		.all() as unknown as Old[];
	const groups = new Map<
		string,
		{
			id: string;
			kind: string;
			baseUrl: string | null;
			apiKey: string | null;
			models: string[];
			createdAt: string;
		}
	>();
	const assign: [judgeId: string, providerId: string][] = [];
	for (const j of judges) {
		const baseUrl = j.base_url || null;
		const apiKey = j.api_key || null;
		const key = JSON.stringify([j.provider, baseUrl, apiKey]);
		let g = groups.get(key);
		if (!g) {
			g = {
				id: randomUUID(),
				kind: j.provider,
				baseUrl,
				apiKey,
				models: [],
				createdAt: j.created_at
			};
			groups.set(key, g);
		}
		if (!g.models.includes(j.model)) g.models.push(j.model);
		assign.push([j.id, g.id]);
	}
	const used = new Map<string, number>();
	const insert = d.prepare(
		`INSERT INTO providers (id,label,kind,base_url,api_key,available_models,exposed_models,status,created_at)
		 VALUES (?,?,?,?,?,'[]',?,'unknown',?)`
	);
	for (const g of groups.values()) {
		const base = KIND_LABELS[g.kind] ?? g.kind;
		const host = hostOf(g.baseUrl);
		let label = g.kind === 'openai-compatible' && host ? `${base} (${host})` : base;
		const n = (used.get(label) ?? 0) + 1;
		used.set(label, n);
		if (n > 1) label = `${label} ${n}`;
		insert.run(g.id, label, g.kind, g.baseUrl, g.apiKey, JSON.stringify(g.models), g.createdAt);
	}
	const point = d.prepare('UPDATE judges SET provider_id = ? WHERE id = ?');
	for (const [judgeId, providerId] of assign) point.run(providerId, judgeId);
	d.exec(`
	ALTER TABLE judges DROP COLUMN provider;
	ALTER TABLE judges DROP COLUMN base_url;
	ALTER TABLE judges DROP COLUMN api_key;
	CREATE INDEX judges_provider ON judges(provider_id);
	`);
}

/**
 * v3: judge personas + per-provider concurrency.
 * - judges.persona (JSON, defaults to DEFAULT_PERSONA) and grades.judge_hash. Existing grades are
 *   backfilled with their judge's current configHash (default persona) so they are not all marked
 *   stale by the new judge-config staleness rule.
 * - providers.max_concurrency = MAX of its judges' old max_concurrency (kind default — 1 for
 *   openai-compatible, else 4 — when it has no judges); judges.max_concurrency is dropped.
 */
function migrateV3(d: DatabaseSync): void {
	const def = JSON.stringify(DEFAULT_PERSONA).replace(/'/g, "''");
	d.exec(`
	ALTER TABLE judges ADD COLUMN persona TEXT NOT NULL DEFAULT '${def}';
	ALTER TABLE grades ADD COLUMN judge_hash TEXT NOT NULL DEFAULT '';
	CREATE INDEX grades_judge ON grades(judge_id);
	`);
	const judges = d
		.prepare(
			'SELECT j.id, j.model, j.temperature, p.kind FROM judges j JOIN providers p ON p.id = j.provider_id'
		)
		.all() as unknown as { id: string; model: string; temperature: number; kind: string }[];
	const set = d.prepare('UPDATE grades SET judge_hash = ? WHERE judge_id = ?');
	for (const j of judges) {
		const hash = judgeConfigHash({
			provider: j.kind as ProviderKind,
			model: j.model,
			temperature: Number(j.temperature),
			persona: DEFAULT_PERSONA
		});
		set.run(hash, j.id);
	}
	d.exec(`
	ALTER TABLE providers ADD COLUMN max_concurrency INTEGER NOT NULL DEFAULT 4;
	UPDATE providers SET max_concurrency = COALESCE(
		(SELECT MAX(j.max_concurrency) FROM judges j WHERE j.provider_id = providers.id),
		CASE kind WHEN 'openai-compatible' THEN 1 ELSE 4 END);
	ALTER TABLE judges DROP COLUMN max_concurrency;
	`);
}

/**
 * v4: the refinement assistant is configured independently of judges. The stored app settings lose
 * `assistantJudgeId` and gain `assistant` (AssistantConfig): provider/model/temperature are copied
 * from the judge it pointed at, else from the first enabled judge (the old runtime fallback), else
 * DEFAULT_ASSISTANT (unconfigured). The prompt starts from the default preset.
 */
function migrateV4(d: DatabaseSync): void {
	const row = d.prepare("SELECT value FROM settings WHERE key = 'app'").get() as
		{ value: string } | undefined;
	let stored: Record<string, unknown> = {};
	try {
		const parsed: unknown = row ? JSON.parse(row.value) : {};
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
			stored = parsed as Record<string, unknown>;
	} catch {
		/* corrupt settings → defaults */
	}
	type J = { provider_id: string; model: string; temperature: number };
	const byId = d.prepare('SELECT provider_id, model, temperature FROM judges WHERE id = ?');
	const firstEnabled = d.prepare(
		'SELECT provider_id, model, temperature FROM judges WHERE enabled = 1 ORDER BY created_at, rowid LIMIT 1'
	);
	const ref = typeof stored.assistantJudgeId === 'string' ? stored.assistantJudgeId : null;
	const judge = ((ref ? byId.get(ref) : undefined) ?? firstEnabled.get()) as J | undefined;
	const { assistantJudgeId: _drop, ...rest } = stored;
	void _drop;
	const assistant = judge
		? {
				...DEFAULT_ASSISTANT,
				providerId: judge.provider_id,
				model: judge.model,
				temperature: Math.min(1, Math.max(0, Number(judge.temperature) || 0))
			}
		: { ...DEFAULT_ASSISTANT };
	if (!row && !judge) return; // nothing stored, nothing to carry over: defaults apply
	d.prepare(
		"INSERT INTO settings (key, value) VALUES ('app', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
	).run(JSON.stringify({ ...rest, assistant }));
}

/**
 * v5: submissions made of several PDFs (.zip uploads).
 * - `document_files` (one row per PDF; `storage_path` relative to the data dir).
 * - `document_pages` is rebuilt with `file_id` (FK → document_files, cascade) and keyed by (file_id, page).
 * - `documents.source` ('pdf' | 'zip', backfilled 'pdf') and `documents.skipped` (JSON, '[]').
 * Every existing document gets exactly one file: filename = the document's, archive_path NULL, ord 0,
 * its size/pages/sha, storage_path = the legacy `uploads/<docId>.pdf` (so old uploads keep working).
 * File status mirrors the document's (a stuck 'processing' document's file is 'error').
 */
function migrateV5(d: DatabaseSync): void {
	d.exec(`
	CREATE TABLE document_files (
		id TEXT PRIMARY KEY,
		document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
		filename TEXT NOT NULL,
		archive_path TEXT,
		ord INTEGER NOT NULL DEFAULT 0,
		size_bytes INTEGER NOT NULL DEFAULT 0,
		page_count INTEGER NOT NULL DEFAULT 0,
		sha256 TEXT NOT NULL DEFAULT '',
		status TEXT NOT NULL,
		error TEXT,
		storage_path TEXT NOT NULL
	);
	CREATE INDEX document_files_document ON document_files(document_id, ord);
	ALTER TABLE documents ADD COLUMN source TEXT NOT NULL DEFAULT 'pdf';
	ALTER TABLE documents ADD COLUMN skipped TEXT NOT NULL DEFAULT '[]';
	`);
	type Doc = {
		id: string;
		filename: string;
		size_bytes: number;
		page_count: number;
		sha256: string;
		status: string;
		error: string | null;
	};
	const docs = d
		.prepare('SELECT id, filename, size_bytes, page_count, sha256, status, error FROM documents')
		.all() as unknown as Doc[];
	const insert = d.prepare(
		`INSERT INTO document_files (id,document_id,filename,archive_path,ord,size_bytes,page_count,sha256,status,error,storage_path)
		 VALUES (?,?,?,NULL,0,?,?,?,?,?,?)`
	);
	const fileOf = new Map<string, string>();
	for (const doc of docs) {
		const fileId = randomUUID();
		fileOf.set(doc.id, fileId);
		const ok = doc.status === 'ready';
		insert.run(
			fileId,
			doc.id,
			doc.filename,
			Number(doc.size_bytes),
			Number(doc.page_count),
			doc.sha256,
			ok ? 'ready' : 'error',
			ok ? doc.error : (doc.error ?? 'Processing did not finish'),
			`uploads/${doc.id}.pdf`
		);
	}
	d.exec(`
	CREATE TABLE document_pages_v5 (
		document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
		file_id TEXT NOT NULL REFERENCES document_files(id) ON DELETE CASCADE,
		page INTEGER NOT NULL,
		text TEXT NOT NULL,
		PRIMARY KEY (file_id, page)
	);
	`);
	const copy = d.prepare(
		`INSERT INTO document_pages_v5 (document_id, file_id, page, text)
		 SELECT document_id, ?, page, text FROM document_pages WHERE document_id = ?`
	);
	for (const [docId, fileId] of fileOf) copy.run(fileId, docId);
	d.exec(`
	DROP TABLE document_pages;
	ALTER TABLE document_pages_v5 RENAME TO document_pages;
	CREATE INDEX document_pages_document ON document_pages(document_id);
	`);
}

export const MIGRATIONS: Migration[] = [
	// v1
	`
	CREATE TABLE judges (
		id TEXT PRIMARY KEY,
		label TEXT NOT NULL,
		provider TEXT NOT NULL,
		model TEXT NOT NULL,
		base_url TEXT,
		api_key TEXT,
		enabled INTEGER NOT NULL DEFAULT 1,
		temperature REAL NOT NULL DEFAULT 0,
		max_concurrency INTEGER NOT NULL DEFAULT 2,
		created_at TEXT NOT NULL
	);
	CREATE TABLE settings (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL
	);
	CREATE TABLE rubrics (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		description TEXT NOT NULL DEFAULT '',
		context TEXT NOT NULL DEFAULT '',
		version INTEGER NOT NULL DEFAULT 1,
		assumptions TEXT NOT NULL DEFAULT '[]',
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL
	);
	CREATE TABLE criteria (
		id TEXT PRIMARY KEY,
		rubric_id TEXT NOT NULL REFERENCES rubrics(id) ON DELETE CASCADE,
		parent_id TEXT REFERENCES criteria(id) ON DELETE CASCADE,
		ord INTEGER NOT NULL DEFAULT 0,
		title TEXT NOT NULL,
		description TEXT NOT NULL DEFAULT '',
		weight REAL NOT NULL DEFAULT 1,
		scale_min REAL NOT NULL DEFAULT 0,
		scale_max REAL NOT NULL DEFAULT 4,
		levels TEXT NOT NULL DEFAULT '[]',
		assumptions TEXT NOT NULL DEFAULT '[]',
		measures TEXT NOT NULL DEFAULT '[]',
		compile_status TEXT NOT NULL DEFAULT 'uncompiled',
		hash TEXT NOT NULL DEFAULT '',
		measures_authored_hash TEXT,
		updated_at TEXT NOT NULL
	);
	CREATE INDEX criteria_rubric ON criteria(rubric_id);
	CREATE TABLE documents (
		id TEXT PRIMARY KEY,
		rubric_id TEXT NOT NULL REFERENCES rubrics(id) ON DELETE CASCADE,
		filename TEXT NOT NULL,
		size_bytes INTEGER NOT NULL,
		page_count INTEGER NOT NULL DEFAULT 0,
		sha256 TEXT NOT NULL,
		status TEXT NOT NULL,
		error TEXT,
		uploaded_at TEXT NOT NULL
	);
	CREATE INDEX documents_rubric ON documents(rubric_id);
	CREATE TABLE document_pages (
		document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
		page INTEGER NOT NULL,
		text TEXT NOT NULL,
		PRIMARY KEY (document_id, page)
	);
	CREATE TABLE grades (
		id TEXT PRIMARY KEY,
		rubric_id TEXT NOT NULL REFERENCES rubrics(id) ON DELETE CASCADE,
		document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
		criterion_id TEXT NOT NULL REFERENCES criteria(id) ON DELETE CASCADE,
		judge_id TEXT NOT NULL REFERENCES judges(id) ON DELETE CASCADE,
		criterion_hash TEXT NOT NULL,
		rubric_version INTEGER NOT NULL,
		status TEXT NOT NULL,
		measure_results TEXT NOT NULL DEFAULT '[]',
		score REAL,
		normalized REAL,
		confidence REAL,
		summary TEXT NOT NULL DEFAULT '',
		error TEXT,
		duration_ms INTEGER,
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		UNIQUE (document_id, criterion_id, judge_id)
	);
	CREATE INDEX grades_rubric ON grades(rubric_id);
	CREATE INDEX grades_criterion ON grades(criterion_id);
	CREATE TABLE rubric_changes (
		id TEXT PRIMARY KEY,
		rubric_id TEXT NOT NULL REFERENCES rubrics(id) ON DELETE CASCADE,
		version INTEGER NOT NULL,
		summary TEXT NOT NULL,
		source TEXT NOT NULL,
		affected_criterion_ids TEXT NOT NULL DEFAULT '[]',
		created_at TEXT NOT NULL
	);
	CREATE INDEX changes_rubric ON rubric_changes(rubric_id);
	CREATE TABLE chat_messages (
		id TEXT PRIMARY KEY,
		rubric_id TEXT NOT NULL REFERENCES rubrics(id) ON DELETE CASCADE,
		role TEXT NOT NULL,
		content TEXT NOT NULL DEFAULT '',
		proposal_ids TEXT NOT NULL DEFAULT '[]',
		questions TEXT NOT NULL DEFAULT '[]',
		created_at TEXT NOT NULL
	);
	CREATE INDEX messages_rubric ON chat_messages(rubric_id);
	CREATE TABLE proposals (
		id TEXT PRIMARY KEY,
		rubric_id TEXT NOT NULL REFERENCES rubrics(id) ON DELETE CASCADE,
		message_id TEXT NOT NULL,
		summary TEXT NOT NULL DEFAULT '',
		rationale TEXT NOT NULL DEFAULT '',
		edits TEXT NOT NULL DEFAULT '[]',
		status TEXT NOT NULL DEFAULT 'pending',
		affected_criterion_ids TEXT NOT NULL DEFAULT '[]',
		created_at TEXT NOT NULL
	);
	CREATE INDEX proposals_rubric ON proposals(rubric_id);
	`,
	// v2
	migrateV2,
	// v3
	migrateV3,
	// v4
	migrateV4,
	// v5
	migrateV5,
	// v6: LLM request log (Activity). No foreign keys: rows outlive the judges/rubrics/documents they
	// mention (labels are snapshotted). Token figures are columns (NULL = not reported) so they can be summed.
	`
	CREATE TABLE llm_requests (
		id TEXT PRIMARY KEY,
		started_at TEXT NOT NULL,
		finished_at TEXT,
		duration_ms INTEGER,
		purpose TEXT NOT NULL,
		provider_id TEXT,
		provider_label TEXT NOT NULL DEFAULT '',
		provider_kind TEXT NOT NULL,
		model TEXT NOT NULL DEFAULT '',
		judge_id TEXT,
		judge_label TEXT,
		rubric_id TEXT,
		document_id TEXT,
		criterion_id TEXT,
		status TEXT NOT NULL,
		http_status INTEGER,
		error TEXT,
		retries INTEGER NOT NULL DEFAULT 0,
		retry_wait_ms INTEGER NOT NULL DEFAULT 0,
		input_tokens INTEGER,
		output_tokens INTEGER,
		cached_input_tokens INTEGER,
		cache_write_tokens INTEGER,
		reasoning_tokens INTEGER
	);
	CREATE INDEX llm_requests_started ON llm_requests(started_at);
	CREATE INDEX llm_requests_provider ON llm_requests(provider_id);
	CREATE INDEX llm_requests_judge ON llm_requests(judge_id);
	CREATE INDEX llm_requests_rubric ON llm_requests(rubric_id);
	CREATE INDEX llm_requests_purpose ON llm_requests(purpose);
	`,
	// v7: rubric default performance levels + per-criterion inheritance (levels_mode)
	migrateV7,
	// v8: raw HTTP payload capture (diagnostics). One row per HTTP exchange (attempt) of a logged request;
	// bodies are gzip BLOBs; stored_bytes = compressed bodies + header JSON (drives the size cap).
	// Rows go with their request (ON DELETE CASCADE: log clear / prune).
	`
	CREATE TABLE llm_payloads (
		request_id TEXT NOT NULL REFERENCES llm_requests(id) ON DELETE CASCADE,
		attempt INTEGER NOT NULL,
		reason TEXT NOT NULL,
		method TEXT NOT NULL,
		url TEXT NOT NULL,
		request_headers TEXT NOT NULL DEFAULT '{}',
		request_body BLOB,
		response_status INTEGER,
		response_headers TEXT NOT NULL DEFAULT '{}',
		response_body BLOB,
		error TEXT,
		started_at TEXT NOT NULL,
		duration_ms INTEGER,
		request_bytes INTEGER NOT NULL DEFAULT 0,
		response_bytes INTEGER NOT NULL DEFAULT 0,
		truncated INTEGER NOT NULL DEFAULT 0,
		stored_bytes INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (request_id, attempt)
	);
	CREATE INDEX llm_payloads_started ON llm_payloads(started_at);
	ALTER TABLE llm_requests ADD COLUMN payload_count INTEGER NOT NULL DEFAULT 0;
	`,
	// v9: per-provider structured-output mode (auto | json_schema | json_object | prompt); only used by
	// openai-compatible providers. Every existing provider keeps today's behaviour ('auto').
	`ALTER TABLE providers ADD COLUMN structured_output TEXT NOT NULL DEFAULT 'auto';`,
	// v10: .docx files + retained sources + document content hash
	migrateV10,
	// v11: durable work queue (queue_items) + pause flag (queue_state)
	migrateV11,
	// v12: document integrity (findings, per-file scans, screening state) + queue kind 'screen'
	migrateV12,
	// v13: finding fingerprints + active-content details + reviews (dismissed / accepted)
	migrateV13,
	// v14: per-judge "grade all of a submission's criteria in one request" (off for existing judges)
	// and a per-judge output-token cap (unused since: the cap is the global settings.grading.maxOutputTokens)
	`ALTER TABLE judges ADD COLUMN batch_criteria INTEGER NOT NULL DEFAULT 0;
	ALTER TABLE judges ADD COLUMN max_output_tokens INTEGER;`,
	// v15: report summaries (one per submission × criterion) + queue kind 'summary'
	migrateV15,
	// v16: per-provider document budget in characters (NULL: EVALBOT_MAX_DOC_CHARS_<KIND>, else the
	// provider kind's default), and files excluded from what the judges receive
	`ALTER TABLE providers ADD COLUMN max_doc_chars INTEGER;
	ALTER TABLE document_files ADD COLUMN excluded INTEGER NOT NULL DEFAULT 0;`
];

/**
 * v15 (report summaries):
 * - `report_summaries`: the report model's synthesis of all judges' grades of one submission × criterion
 *   (PK document_id + criterion_id, both FK cascade). `input_hash` covers the grades it read: a summary
 *   whose hash no longer matches its cell's grades is out of date. `body` is JSON (consensus,
 *   disagreements, strengths, weaknesses, keyEvidence).
 * - `queue_items` rebuilt: kind also 'summary' (document_id and criterion_id required). Rows copied.
 */
function migrateV15(d: DatabaseSync): void {
	d.exec(`
	CREATE TABLE report_summaries (
		document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
		criterion_id TEXT NOT NULL REFERENCES criteria(id) ON DELETE CASCADE,
		input_hash TEXT NOT NULL,
		model TEXT NOT NULL,
		body TEXT NOT NULL,
		created_at TEXT NOT NULL,
		PRIMARY KEY (document_id, criterion_id)
	);
	CREATE TABLE queue_items_v15 (
		key TEXT PRIMARY KEY,
		kind TEXT NOT NULL CHECK (kind IN ('grade', 'compile', 'screen', 'summary')),
		seq INTEGER NOT NULL UNIQUE,
		status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running')),
		rubric_id TEXT NOT NULL REFERENCES rubrics(id) ON DELETE CASCADE,
		document_id TEXT REFERENCES documents(id) ON DELETE CASCADE,
		criterion_id TEXT REFERENCES criteria(id) ON DELETE CASCADE,
		judge_id TEXT REFERENCES judges(id) ON DELETE CASCADE,
		enqueued_at TEXT NOT NULL,
		started_at TEXT,
		interruptions INTEGER NOT NULL DEFAULT 0,
		prev_grade TEXT,
		options TEXT NOT NULL DEFAULT '{}',
		CHECK (kind <> 'grade' OR (document_id IS NOT NULL AND judge_id IS NOT NULL AND criterion_id IS NOT NULL)),
		CHECK (kind <> 'compile' OR criterion_id IS NOT NULL),
		CHECK (kind <> 'screen' OR document_id IS NOT NULL),
		CHECK (kind <> 'summary' OR (document_id IS NOT NULL AND criterion_id IS NOT NULL))
	);
	INSERT INTO queue_items_v15 (key, kind, seq, status, rubric_id, document_id, criterion_id, judge_id,
		enqueued_at, started_at, interruptions, prev_grade, options)
	SELECT key, kind, seq, status, rubric_id, document_id, criterion_id, judge_id,
		enqueued_at, started_at, interruptions, prev_grade, options FROM queue_items;
	DROP TABLE queue_items;
	ALTER TABLE queue_items_v15 RENAME TO queue_items;
	CREATE INDEX queue_items_rubric ON queue_items(rubric_id);
	CREATE INDEX queue_items_document ON queue_items(document_id);
	CREATE INDEX queue_items_criterion ON queue_items(criterion_id);
	CREATE INDEX queue_items_judge ON queue_items(judge_id);
	`);
}

/**
 * v13 (finding reviews):
 * - `document_findings.fingerprint` (stable identity across rescans): backfilled for every existing row
 *   with `findingFingerprint(file sha256, {kind, page, excerpt})` from `@evalbot/integrity` (the same
 *   function the app uses at runtime; '' as the file hash for rows without a file). Existing rows have
 *   no active-content details, so their fingerprints are computed without them; the scanner-version
 *   bump that ships with v13 rescans those files anyway.
 * - `document_findings.active_content` (JSON ActiveContentDetail, NULL until a rescan fills it).
 * - `finding_reviews`: one decision per (document, fingerprint), status 'dismissed' | 'accepted', note,
 *   reviewed_at; goes with its document (ON DELETE CASCADE). Rescans never delete reviews, so they
 *   apply again to identical findings. Reviews change no content hash (judges never see them).
 */
function migrateV13(d: DatabaseSync): void {
	d.exec(`
	ALTER TABLE document_findings ADD COLUMN fingerprint TEXT NOT NULL DEFAULT '';
	ALTER TABLE document_findings ADD COLUMN active_content TEXT;
	CREATE INDEX document_findings_fingerprint ON document_findings(document_id, fingerprint);
	CREATE TABLE finding_reviews (
		document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
		fingerprint TEXT NOT NULL,
		status TEXT NOT NULL CHECK (status IN ('dismissed', 'accepted')),
		note TEXT NOT NULL DEFAULT '',
		reviewed_at TEXT,
		PRIMARY KEY (document_id, fingerprint)
	);
	`);
	const set = d.prepare('UPDATE document_findings SET fingerprint = ? WHERE id = ?');
	for (const r of d
		.prepare(
			`SELECT x.id, x.kind, x.page, x.excerpt, f.sha256 FROM document_findings x
			 LEFT JOIN document_files f ON f.id = x.file_id`
		)
		.all())
		set.run(
			findingFingerprint(String(r.sha256 ?? ''), {
				kind: String(r.kind) as FindingKind,
				page: r.page == null ? null : Number(r.page),
				excerpt: String(r.excerpt ?? '')
			}),
			String(r.id)
		);
}

/**
 * v12 (document integrity):
 * - `document_findings`: one row per integrity finding (DocumentFinding) of a submission file
 *   (`file_id` FK cascade; NULL = submission level), `source` 'scan' (detectors, file names) or 'screen'
 *   (LLM screening: `confidence`, `category`, and the flagged span `span_start`/`span_end` in the page's
 *   candidate text, used for the judge text), `bbox` JSON, `ord` = order within the file's scan.
 * - `file_scans`: per-file scan state — `scanner_version`, `scanned_at`, `hidden_chars`, `pages` (JSON
 *   ScannedPage[]: visible text + hidden segments, what judgeText / quote checks need; NULL when the scan
 *   failed, with `error`). No row = never scanned: existing files are scanned by the startup rescan.
 * - `documents.screening_status` ('none' | 'queued' | 'running' | 'done' | 'error'), `screening_at`,
 *   `screening_error`, `screening_hash` (hash of the scanned content the last screening ran on).
 * - `queue_items` rebuilt: kind also 'screen' (document_id required), criterion_id nullable (required for
 *   'grade' and 'compile' rows). Existing rows are copied unchanged.
 * Content hashes and grades are untouched here; a document's hash changes only once a scan shows that
 * the judge-facing text differs from the raw text its grades were made on.
 */
function migrateV12(d: DatabaseSync): void {
	d.exec(`
	CREATE TABLE document_findings (
		id TEXT PRIMARY KEY,
		document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
		file_id TEXT REFERENCES document_files(id) ON DELETE CASCADE,
		source TEXT NOT NULL DEFAULT 'scan' CHECK (source IN ('scan', 'screen')),
		ord INTEGER NOT NULL DEFAULT 0,
		page INTEGER,
		kind TEXT NOT NULL,
		severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'high')),
		excerpt TEXT NOT NULL DEFAULT '',
		detail TEXT NOT NULL DEFAULT '',
		hidden INTEGER NOT NULL DEFAULT 0,
		bbox TEXT,
		confidence REAL,
		category TEXT,
		span_start INTEGER,
		span_end INTEGER,
		created_at TEXT NOT NULL
	);
	CREATE INDEX document_findings_document ON document_findings(document_id, source);
	CREATE INDEX document_findings_file ON document_findings(file_id);
	CREATE TABLE file_scans (
		file_id TEXT PRIMARY KEY REFERENCES document_files(id) ON DELETE CASCADE,
		document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
		scanner_version TEXT NOT NULL,
		scanned_at TEXT NOT NULL,
		hidden_chars INTEGER NOT NULL DEFAULT 0,
		pages TEXT,
		error TEXT
	);
	CREATE INDEX file_scans_document ON file_scans(document_id);
	ALTER TABLE documents ADD COLUMN screening_status TEXT NOT NULL DEFAULT 'none';
	ALTER TABLE documents ADD COLUMN screening_at TEXT;
	ALTER TABLE documents ADD COLUMN screening_error TEXT;
	ALTER TABLE documents ADD COLUMN screening_hash TEXT;
	CREATE TABLE queue_items_v12 (
		key TEXT PRIMARY KEY,
		kind TEXT NOT NULL CHECK (kind IN ('grade', 'compile', 'screen')),
		seq INTEGER NOT NULL UNIQUE,
		status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running')),
		rubric_id TEXT NOT NULL REFERENCES rubrics(id) ON DELETE CASCADE,
		document_id TEXT REFERENCES documents(id) ON DELETE CASCADE,
		criterion_id TEXT REFERENCES criteria(id) ON DELETE CASCADE,
		judge_id TEXT REFERENCES judges(id) ON DELETE CASCADE,
		enqueued_at TEXT NOT NULL,
		started_at TEXT,
		interruptions INTEGER NOT NULL DEFAULT 0,
		prev_grade TEXT,
		options TEXT NOT NULL DEFAULT '{}',
		CHECK (kind <> 'grade' OR (document_id IS NOT NULL AND judge_id IS NOT NULL AND criterion_id IS NOT NULL)),
		CHECK (kind <> 'compile' OR criterion_id IS NOT NULL),
		CHECK (kind <> 'screen' OR document_id IS NOT NULL)
	);
	INSERT INTO queue_items_v12 (key, kind, seq, status, rubric_id, document_id, criterion_id, judge_id,
		enqueued_at, started_at, interruptions, prev_grade, options)
	SELECT key, kind, seq, status, rubric_id, document_id, criterion_id, judge_id,
		enqueued_at, started_at, interruptions, prev_grade, options FROM queue_items;
	DROP TABLE queue_items;
	ALTER TABLE queue_items_v12 RENAME TO queue_items;
	CREATE INDEX queue_items_rubric ON queue_items(rubric_id);
	CREATE INDEX queue_items_document ON queue_items(document_id);
	CREATE INDEX queue_items_criterion ON queue_items(criterion_id);
	CREATE INDEX queue_items_judge ON queue_items(judge_id);
	`);
}

/**
 * v11 (durable queue):
 * - `queue_items`: one row per queued or running work item — a grading cell (kind 'grade':
 *   document × criterion × judge) or a criterion compile (kind 'compile'). `key` is the QueueItem key
 *   ("grade:<doc>:<criterion>:<judge>" / "compile:<criterion>"); `seq` is the global FIFO order (taken
 *   from `queue_state.next_seq`, so it only increases); `prev_grade` is the JSON snapshot of the cell's
 *   previous done grade (restored when the item is cancelled); `options` is JSON (e.g. `{batch,
 *   concurrency}` for compiles, `{requeued}` for a cell queued again while it runs). Rows disappear with
 *   their rubric, document, criterion or judge (ON DELETE CASCADE).
 * - `queue_state`: a single row (id = 1) with `paused` (0/1) and `next_seq`.
 * - Grades left 'queued'/'running' by the in-memory queue (none of them has an item): a row that still
 *   carries a previous completed result (a score or measure results) goes back to 'done' (error NULL);
 *   every other one becomes 'error' "Interrupted (server restarted)".
 */
function migrateV11(d: DatabaseSync): void {
	d.exec(`
	CREATE TABLE queue_items (
		key TEXT PRIMARY KEY,
		kind TEXT NOT NULL CHECK (kind IN ('grade', 'compile')),
		seq INTEGER NOT NULL UNIQUE,
		status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running')),
		rubric_id TEXT NOT NULL REFERENCES rubrics(id) ON DELETE CASCADE,
		document_id TEXT REFERENCES documents(id) ON DELETE CASCADE,
		criterion_id TEXT NOT NULL REFERENCES criteria(id) ON DELETE CASCADE,
		judge_id TEXT REFERENCES judges(id) ON DELETE CASCADE,
		enqueued_at TEXT NOT NULL,
		started_at TEXT,
		interruptions INTEGER NOT NULL DEFAULT 0,
		prev_grade TEXT,
		options TEXT NOT NULL DEFAULT '{}',
		CHECK (kind = 'compile' OR (document_id IS NOT NULL AND judge_id IS NOT NULL))
	);
	CREATE INDEX queue_items_rubric ON queue_items(rubric_id);
	CREATE INDEX queue_items_document ON queue_items(document_id);
	CREATE INDEX queue_items_criterion ON queue_items(criterion_id);
	CREATE INDEX queue_items_judge ON queue_items(judge_id);
	CREATE TABLE queue_state (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		paused INTEGER NOT NULL DEFAULT 0,
		next_seq INTEGER NOT NULL DEFAULT 1
	);
	INSERT INTO queue_state (id, paused, next_seq) VALUES (1, 0, 1);
	`);
	const t = new Date().toISOString();
	d.prepare(
		`UPDATE grades SET status = 'done', error = NULL, updated_at = ?
		 WHERE status IN ('queued', 'running')
		   AND (score IS NOT NULL OR COALESCE(measure_results, '[]') NOT IN ('', '[]'))`
	).run(t);
	d.prepare(
		`UPDATE grades SET status = 'error', error = 'Interrupted (server restarted)', updated_at = ?
		 WHERE status IN ('queued', 'running')`
	).run(t);
}

/**
 * v10 (.docx support, reprocessing):
 * - `document_files.kind` ('pdf' | 'docx', backfilled 'pdf') and `document_files.page_basis`
 *   ('pdf' | 'rendered' | 'estimated', backfilled 'pdf').
 * - `documents.source_path` (retained original archive, relative to the data dir; NULL = not kept, as
 *   for every upload made before v10).
 * - `documents.content_hash` = sha256 over the document's file sha256s in file order (ord, then id),
 *   joined with '\n' (a frozen copy of hash.documentContentHash); computed here for every document.
 * - `grades.document_hash` = the document's content hash, so existing grades are NOT stale.
 */
function migrateV10(d: DatabaseSync): void {
	d.exec(`
	ALTER TABLE document_files ADD COLUMN kind TEXT NOT NULL DEFAULT 'pdf';
	ALTER TABLE document_files ADD COLUMN page_basis TEXT NOT NULL DEFAULT 'pdf';
	ALTER TABLE documents ADD COLUMN content_hash TEXT NOT NULL DEFAULT '';
	ALTER TABLE documents ADD COLUMN source_path TEXT;
	ALTER TABLE grades ADD COLUMN document_hash TEXT NOT NULL DEFAULT '';
	`);
	const shas = new Map<string, string[]>();
	for (const r of d.prepare('SELECT id FROM documents').all()) shas.set(String(r.id), []);
	for (const r of d
		.prepare('SELECT document_id, sha256 FROM document_files ORDER BY document_id, ord, id')
		.all()) {
		shas.get(String(r.document_id))?.push(String(r.sha256 ?? ''));
	}
	const setDoc = d.prepare('UPDATE documents SET content_hash = ? WHERE id = ?');
	for (const [id, list] of shas)
		setDoc.run(createHash('sha256').update(list.join('\n')).digest('hex'), id);
	d.exec(`UPDATE grades SET document_hash = COALESCE(
		(SELECT content_hash FROM documents WHERE documents.id = grades.document_id), '')`);
}

/**
 * The generic 0–4 levels as they were when v7 was written. A frozen copy (not imported) so this
 * migration keeps its meaning even if the app's defaults change later.
 */
const V7_GENERIC_LEVELS: { score: number; label: string; descriptor: string }[] = [
	{
		score: 0,
		label: 'Unacceptable',
		descriptor: 'Does not address the criterion, or the response is fundamentally deficient.'
	},
	{
		score: 1,
		label: 'Marginal',
		descriptor: 'Addresses the criterion only partially; significant weaknesses or omissions.'
	},
	{
		score: 2,
		label: 'Acceptable',
		descriptor:
			'Meets the basic requirements of the criterion; weaknesses are minor and correctable.'
	},
	{
		score: 3,
		label: 'Good',
		descriptor: 'Fully meets the criterion with clear, well-supported detail and few weaknesses.'
	},
	{
		score: 4,
		label: 'Outstanding',
		descriptor:
			'Exceeds the criterion with exceptional, specific and well-substantiated detail; no weaknesses.'
	}
];

/**
 * v7: `rubrics.default_levels` (JSON) = the generic 0–4 levels for every rubric;
 * `criteria.levels_mode` = 'inherit' when the criterion's scale is 0..4 and its levels equal those
 * defaults exactly (same order, scores, labels, descriptors), else 'custom'. Levels, scales and hashes
 * are untouched, so no grade becomes stale.
 */
function migrateV7(d: DatabaseSync): void {
	d.exec(`
	ALTER TABLE rubrics ADD COLUMN default_levels TEXT NOT NULL DEFAULT '[]';
	ALTER TABLE criteria ADD COLUMN levels_mode TEXT NOT NULL DEFAULT 'custom';
	`);
	d.prepare('UPDATE rubrics SET default_levels = ?').run(JSON.stringify(V7_GENERIC_LEVELS));
	const isGeneric = (raw: unknown): boolean => {
		if (typeof raw !== 'string') return false;
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return false;
		}
		if (!Array.isArray(parsed) || parsed.length !== V7_GENERIC_LEVELS.length) return false;
		return V7_GENERIC_LEVELS.every((g, i) => {
			const l = parsed[i] as Record<string, unknown> | null;
			return (
				!!l &&
				typeof l === 'object' &&
				l.score === g.score &&
				l.label === g.label &&
				(l.descriptor ?? '') === g.descriptor
			);
		});
	};
	const inherit = d.prepare("UPDATE criteria SET levels_mode = 'inherit' WHERE id = ?");
	for (const r of d.prepare('SELECT id, scale_min, scale_max, levels FROM criteria').all()) {
		if (Number(r.scale_min) === 0 && Number(r.scale_max) === 4 && isGeneric(r.levels))
			inherit.run(r.id as string);
	}
}

/** Apply pending migrations (each in its own transaction). `upTo` limits the target version (tests). */
export function migrate(d: DatabaseSync, upTo = MIGRATIONS.length): void {
	const row = d.prepare('PRAGMA user_version').get() as { user_version: number };
	let v = Number(row.user_version);
	while (v < upTo) {
		d.exec('BEGIN');
		try {
			const m = MIGRATIONS[v];
			if (typeof m === 'string') d.exec(m);
			else m(d);
			d.exec(`PRAGMA user_version = ${v + 1}`);
			d.exec('COMMIT');
		} catch (e) {
			d.exec('ROLLBACK');
			throw e;
		}
		v++;
	}
}

// Singleton on globalThis so HMR / duplicate module instances share one connection.
const KEY = Symbol.for('evalbot.db');
const APPLIED = Symbol.for('evalbot.db.migrations');
type G = typeof globalThis & { [KEY]?: DatabaseSync; [APPLIED]?: number };

/** Lazily opens (and migrates) the SQLite database. */
export function db(): DatabaseSync {
	const g = globalThis as G;
	const open = g[KEY];
	if (open) {
		// Dev HMR keeps the connection across module reloads: apply migrations added since it opened.
		if ((g[APPLIED] ?? 0) < MIGRATIONS.length) {
			migrate(open);
			g[APPLIED] = MIGRATIONS.length;
		}
		return open;
	}
	mkdirSync(uploadsDir(), { recursive: true });
	const d = new DatabaseSync(join(dataDir(), 'evalbot.db'));
	d.exec('PRAGMA journal_mode = WAL');
	d.exec('PRAGMA foreign_keys = ON');
	d.exec('PRAGMA busy_timeout = 5000');
	migrate(d);
	g[KEY] = d;
	g[APPLIED] = MIGRATIONS.length;
	return d;
}

/** Close the connection (tests). */
export function closeDb(): void {
	const g = globalThis as G;
	g[KEY]?.close();
	delete g[KEY];
	delete g[APPLIED];
}

let depth = 0;
/** Run fn in a transaction (nested calls join the outer transaction). */
export function tx<T>(fn: () => T): T {
	const d = db();
	if (depth > 0) return fn();
	d.exec('BEGIN IMMEDIATE');
	depth++;
	try {
		const out = fn();
		d.exec('COMMIT');
		return out;
	} catch (e) {
		d.exec('ROLLBACK');
		throw e;
	} finally {
		depth--;
	}
}
