// Stored raw HTTP payloads of logged LLM requests (diagnostics; `llm_payloads`, migration v8).
// Capture happens in `llm/capture.ts`; `requestLog.trackRequest` hands the finished scope here, which
// decides by `settings.diagnostics.capturePayloads` whether to keep it, gzips the bodies, and keeps
// the table under `maxPayloadMB` (compressed) by pruning the oldest requests' payloads.
import { gunzipSync, gzipSync } from 'node:zlib';
import type { DiagnosticsSettings, LlmPayload, LlmRequestLog } from '#lib/types';
import { db, tx } from './db';
import { responseText, type CapturedExchange } from './llm/capture';

export const DEFAULT_DIAGNOSTICS: DiagnosticsSettings = {
	capturePayloads: 'failures',
	maxPayloadMB: 500
};
export const PAYLOAD_MB_MIN = 10;
export const PAYLOAD_MB_MAX = 10_000;

/** Fill missing/invalid fields from DEFAULT_DIAGNOSTICS. */
export function normalizeDiagnostics(raw: unknown): DiagnosticsSettings {
	const d = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
	const mode = d.capturePayloads;
	const mb = Number(d.maxPayloadMB);
	return {
		capturePayloads:
			mode === 'off' || mode === 'failures' || mode === 'all'
				? mode
				: DEFAULT_DIAGNOSTICS.capturePayloads,
		maxPayloadMB:
			Number.isFinite(mb) && mb >= PAYLOAD_MB_MIN && mb <= PAYLOAD_MB_MAX
				? Math.round(mb)
				: DEFAULT_DIAGNOSTICS.maxPayloadMB
	};
}

export interface CaptureOutcome {
	status: LlmRequestLog['status'];
	retries: number;
}

/**
 * Keep the payloads of a finished request? 'off' → never; 'all' → always (if any were captured);
 * 'failures' → when the request did not end ok, retried, needed a repair/fallback, or any attempt has
 * an error or an HTTP error status.
 */
export function shouldKeep(
	mode: DiagnosticsSettings['capturePayloads'],
	outcome: CaptureOutcome,
	exchanges: Pick<CapturedExchange, 'reason' | 'error' | 'responseStatus'>[]
): boolean {
	if (mode === 'off' || exchanges.length === 0) return false;
	if (mode === 'all') return true;
	if (outcome.status !== 'ok' || outcome.retries > 0) return true;
	return exchanges.some(
		(e) =>
			e.reason === 'repair' ||
			e.reason === 'fallback' ||
			e.reason === 'retry' ||
			!!e.error ||
			(e.responseStatus !== null && e.responseStatus >= 400)
	);
}

// ---------------------------------------------------------------- size accounting

const PRUNE_CHECK_EVERY = 50;
let knownTotal: number | null = null;
let insertsSinceCheck = 0;

/**
 * Forget the cached total (after deletes done elsewhere, e.g. log clear / prune cascades). The total
 * is otherwise tracked incrementally; it is also re-read from SUM() every PRUNE_CHECK_EVERY stores.
 */
export function invalidatePayloadTotal(): void {
	knownTotal = null;
}

function totalBytes(): number {
	if (knownTotal === null) {
		const r = db().prepare('SELECT COALESCE(SUM(stored_bytes), 0) AS n FROM llm_payloads').get();
		knownTotal = Number(r?.n ?? 0);
	}
	return knownTotal;
}

/**
 * Delete the payloads of the oldest requests until the compressed total is at most `maxBytes`
 * (down to 90% of it, so pruning does not run on every insert). Returns the number of requests pruned.
 */
export function prunePayloads(maxBytes: number): number {
	knownTotal = null;
	let total = totalBytes();
	if (total <= maxBytes) return 0;
	const target = Math.floor(maxBytes * 0.9);
	const groups = db()
		.prepare(
			`SELECT request_id, SUM(stored_bytes) AS bytes, MIN(started_at) AS first
			 FROM llm_payloads GROUP BY request_id ORDER BY first ASC, request_id ASC`
		)
		.iterate() as Iterable<{ request_id: string; bytes: number }>;
	const victims: string[] = [];
	for (const g of groups) {
		if (total <= target) break;
		victims.push(g.request_id);
		total -= Number(g.bytes);
	}
	tx(() => {
		const delP = db().prepare('DELETE FROM llm_payloads WHERE request_id = ?');
		const reset = db().prepare('UPDATE llm_requests SET payload_count = 0 WHERE id = ?');
		for (const id of victims) {
			delP.run(id);
			reset.run(id);
		}
	});
	knownTotal = null;
	return victims.length;
}

// ---------------------------------------------------------------- writes

const gz = (s: string | null): Uint8Array | null => (s === null ? null : gzipSync(Buffer.from(s)));
const gunz = (b: unknown): string | null =>
	b instanceof Uint8Array ? gunzipSync(b).toString('utf8') : null;

/**
 * Store the exchanges of one request (replacing any stored before) and set its payload_count.
 * Returns the number stored. Then enforces `maxPayloadMB`.
 */
export function storePayloads(
	requestId: string,
	exchanges: CapturedExchange[],
	maxPayloadMB = DEFAULT_DIAGNOSTICS.maxPayloadMB
): number {
	let added = 0;
	let removed = 0;
	const before = totalBytes();
	tx(() => {
		const d = db();
		removed = Number(
			d
				.prepare(
					'SELECT COALESCE(SUM(stored_bytes), 0) AS n FROM llm_payloads WHERE request_id = ?'
				)
				.get(requestId)?.n ?? 0
		);
		d.prepare('DELETE FROM llm_payloads WHERE request_id = ?').run(requestId);
		const ins = d.prepare(
			`INSERT INTO llm_payloads (request_id, attempt, reason, method, url, request_headers, request_body,
			 response_status, response_headers, response_body, error, started_at, duration_ms, request_bytes,
			 response_bytes, truncated, stored_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		);
		for (const ex of exchanges) {
			const reqHeaders = JSON.stringify(ex.requestHeaders);
			const resHeaders = JSON.stringify(ex.responseHeaders);
			const reqBody = gz(ex.requestBody);
			const resBody = gz(responseText(ex));
			const stored =
				(reqBody?.byteLength ?? 0) +
				(resBody?.byteLength ?? 0) +
				reqHeaders.length +
				resHeaders.length +
				(ex.error?.length ?? 0) +
				ex.url.length;
			ins.run(
				requestId,
				ex.attempt,
				ex.reason,
				ex.method,
				ex.url,
				reqHeaders,
				reqBody,
				ex.responseStatus,
				resHeaders,
				resBody,
				ex.error,
				ex.startedAt,
				ex.durationMs,
				ex.requestBytes,
				ex.responseBytes,
				ex.truncated ? 1 : 0,
				stored
			);
			added += stored;
		}
		d.prepare('UPDATE llm_requests SET payload_count = ? WHERE id = ?').run(
			exchanges.length,
			requestId
		);
	});
	knownTotal = before - removed + added;
	const max = maxPayloadMB * 1024 * 1024;
	if (++insertsSinceCheck >= PRUNE_CHECK_EVERY) {
		insertsSinceCheck = 0;
		knownTotal = null; // resync with the table
	}
	if (totalBytes() > max) prunePayloads(max);
	return exchanges.length;
}

/** Delete every stored payload (the request log stays). Returns the number of rows removed. */
export function purgePayloads(): number {
	const n = tx(() => {
		const r = db().prepare('DELETE FROM llm_payloads').run();
		db().prepare('UPDATE llm_requests SET payload_count = 0 WHERE payload_count <> 0').run();
		return Number(r.changes);
	});
	knownTotal = 0;
	return n;
}

// ---------------------------------------------------------------- reads

interface PayloadRow {
	request_id: string;
	attempt: number;
	reason: LlmPayload['reason'];
	method: string;
	url: string;
	request_headers: string;
	request_body: Uint8Array | null;
	response_status: number | null;
	response_headers: string;
	response_body: Uint8Array | null;
	error: string | null;
	started_at: string;
	duration_ms: number | null;
	request_bytes: number;
	response_bytes: number;
	truncated: number;
}

function headersOf(raw: string): Record<string, string> {
	try {
		const v = JSON.parse(raw) as unknown;
		return v && typeof v === 'object' ? (v as Record<string, string>) : {};
	} catch {
		return {};
	}
}

function toPayload(r: PayloadRow): LlmPayload {
	return {
		requestId: r.request_id,
		attempt: r.attempt,
		reason: r.reason,
		method: r.method,
		url: r.url,
		requestHeaders: headersOf(r.request_headers),
		requestBody: gunz(r.request_body),
		responseStatus: r.response_status,
		responseHeaders: headersOf(r.response_headers),
		responseBody: gunz(r.response_body),
		error: r.error,
		startedAt: r.started_at,
		durationMs: r.duration_ms,
		requestBytes: r.request_bytes,
		responseBytes: r.response_bytes,
		truncated: !!r.truncated
	};
}

/** Decompressed payloads of one request, in the order sent. */
export function listPayloads(requestId: string): LlmPayload[] {
	const rows = db()
		.prepare('SELECT * FROM llm_payloads WHERE request_id = ? ORDER BY attempt')
		.all(requestId) as unknown as PayloadRow[];
	return rows.map(toPayload);
}

export interface PayloadStats {
	/** Stored exchanges. */
	count: number;
	/** Compressed size counted against maxPayloadMB. */
	compressedBytes: number;
	/** Requests with payloads. */
	requests: number;
}

export function payloadStats(): PayloadStats {
	const r = db()
		.prepare(
			`SELECT COUNT(*) AS count, COALESCE(SUM(stored_bytes), 0) AS bytes,
			 COUNT(DISTINCT request_id) AS requests FROM llm_payloads`
		)
		.get();
	return {
		count: Number(r?.count ?? 0),
		compressedBytes: Number(r?.bytes ?? 0),
		requests: Number(r?.requests ?? 0)
	};
}
