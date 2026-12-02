/**
 * Retry transient LLM API failures (408/409/425/429/5xx, network). SDK-level retries are disabled
 * (maxRetries: 0 / no retryOptions) so this loop is the only one.
 *
 * Wait before the next attempt, in priority order:
 * 1. `retry-after-ms` header, 2. `retry-after` header (seconds or HTTP date),
 * 3. (429/503 only) the error body: `error.retry_after_seconds`, top-level `retry_after_seconds`,
 *    `error.retry_after` / `retry_after` (numbers or numeric strings), Google `RetryInfo.retryDelay`
 *    ("30s"); bodies are read from the SDK error object or, failing that, JSON inside its message,
 * 4. exponential backoff with equal jitter.
 * Server-specified waits get +0–10% jitter and are capped at `maxWaitMs`
 * (EVALBOT_MAX_RETRY_WAIT_SECONDS, default 300): a longer request fails with RetryWaitTooLongError
 * instead of waiting. A 429/503 that carries a server-specified wait may be retried more often
 * (`rateLimitRetries`, default 8) than other transient errors (`retries`, default 4).
 */
import type { CallMeta } from './types';
import { markAttempt, noteAttemptError } from './capture';

export interface RetryOptions {
	/** Additional attempts after the first for generic transient errors (default EVALBOT_MAX_RETRIES or 4). */
	retries?: number;
	/** Retry limit when a 429/503 carries a server-specified wait (default EVALBOT_MAX_RATE_LIMIT_RETRIES or 8). */
	rateLimitRetries?: number;
	baseMs?: number; // backoff base, default 1000
	maxMs?: number; // backoff cap, default 60_000
	/** Longest server-specified wait we accept (default EVALBOT_MAX_RETRY_WAIT_SECONDS × 1000 = 300 s). */
	maxWaitMs?: number;
	signal?: AbortSignal;
	/** Extra veto, e.g. "don't retry once streaming output was emitted". */
	canRetry?: () => boolean;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	random?: () => number;
	now?: () => number;
	/** Accumulates retries / wait time / last HTTP status for the request log. */
	meta?: CallMeta;
}

export type WaitSource = 'retry-after-ms' | 'retry-after' | 'body' | 'backoff';

function envInt(name: string, fallback: number): number {
	const v = Number(process.env[name]);
	return Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;
}

export const retryDefaults = () => ({
	retries: envInt('EVALBOT_MAX_RETRIES', 4),
	rateLimitRetries: envInt('EVALBOT_MAX_RATE_LIMIT_RETRIES', 8),
	maxWaitMs: envInt('EVALBOT_MAX_RETRY_WAIT_SECONDS', 300) * 1000
});

/** The provider asked us to wait longer than the configured maximum. Not retryable. */
export class RetryWaitTooLongError extends Error {
	constructor(
		readonly waitMs: number,
		readonly maxWaitMs: number,
		readonly httpStatus: number | undefined,
		cause: unknown
	) {
		super(
			`Provider asked to retry after ${Math.ceil(waitMs / 1000)} s, above the limit of ` +
				`${Math.round(maxWaitMs / 1000)} s (EVALBOT_MAX_RETRY_WAIT_SECONDS)` +
				(cause instanceof Error && cause.message ? `: ${cause.message}` : ''),
			{ cause }
		);
		this.name = 'RetryWaitTooLongError';
	}
}

export function isAbortError(err: unknown): boolean {
	if (!err || typeof err !== 'object') return false;
	const name = (err as { name?: string }).name;
	return name === 'AbortError' || name === 'APIUserAbortError';
}

export function errorStatus(err: unknown): number | undefined {
	if (!err || typeof err !== 'object') return undefined;
	const s = (err as { status?: unknown }).status;
	if (typeof s === 'number') return s;
	const code = (err as { code?: unknown }).code;
	if (typeof code === 'number' && code >= 100 && code < 600) return code;
	const hs = (err as { httpStatus?: unknown }).httpStatus;
	if (typeof hs === 'number') return hs;
	return undefined;
}

const NETWORK_CODES = new Set([
	'ECONNRESET',
	'ECONNREFUSED',
	'ETIMEDOUT',
	'EPIPE',
	'EAI_AGAIN',
	'ENOTFOUND',
	'UND_ERR_SOCKET',
	'UND_ERR_CONNECT_TIMEOUT',
	'UND_ERR_HEADERS_TIMEOUT',
	'UND_ERR_BODY_TIMEOUT'
]);

/** True for 408/409/425/429/5xx, and connection/timeout errors. Never for aborts. */
export function isRetryable(err: unknown): boolean {
	if (isAbortError(err) || err instanceof RetryWaitTooLongError) return false;
	const status = errorStatus(err);
	if (status !== undefined) {
		return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
	}
	if (!err || typeof err !== 'object') return false;
	const e = err as { name?: string; code?: unknown; cause?: unknown; message?: string };
	if (e.name === 'APIConnectionError' || e.name === 'APIConnectionTimeoutError') return true;
	if (typeof e.code === 'string' && NETWORK_CODES.has(e.code)) return true;
	if (e.cause && e.cause !== err && isRetryable(e.cause)) return true;
	if (e.name === 'TypeError' && /fetch failed|network/i.test(e.message ?? '')) return true;
	return false;
}

function headerValue(headers: unknown, name: string): string | null {
	if (!headers) return null;
	if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name);
	if (typeof headers === 'object') {
		const rec = headers as Record<string, unknown>;
		const v = rec[name] ?? rec[name.toLowerCase()];
		return typeof v === 'string' ? v : null;
	}
	return null;
}

/** A non-negative number, or a numeric string ("2", " 1.5 "); else null. */
export function numeric(v: unknown): number | null {
	if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null;
	if (typeof v === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(v)) return Number(v);
	return null;
}

/** Wait from retry-after-ms / retry-after headers (ms), or null. */
export function headerRetryAfter(
	err: unknown,
	now = Date.now()
): { ms: number; source: 'retry-after-ms' | 'retry-after' } | null {
	if (!err || typeof err !== 'object') return null;
	const headers =
		(err as { headers?: unknown }).headers ??
		(err as { response?: { headers?: unknown } }).response?.headers;
	const ms = numeric(headerValue(headers, 'retry-after-ms'));
	if (ms !== null) return { ms, source: 'retry-after-ms' };
	const ra = headerValue(headers, 'retry-after');
	if (!ra) return null;
	const secs = numeric(ra);
	if (secs !== null) return { ms: secs * 1000, source: 'retry-after' };
	const date = Date.parse(ra);
	if (Number.isFinite(date)) return { ms: Math.max(0, date - now), source: 'retry-after' };
	return null;
}

/** Back-compat: header-derived wait in ms, or null. */
export function retryAfterMs(err: unknown, now = Date.now()): number | null {
	return headerRetryAfter(err, now)?.ms ?? null;
}

function asObject(v: unknown): Record<string, unknown> | null {
	return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** JSON object embedded in an error message (e.g. Gemini's ApiError, or "429 {...}"), or null. */
function jsonInMessage(message: unknown): Record<string, unknown> | null {
	if (typeof message !== 'string') return null;
	const start = message.indexOf('{');
	const end = message.lastIndexOf('}');
	if (start < 0 || end <= start) return null;
	try {
		return asObject(JSON.parse(message.slice(start, end + 1)));
	} catch {
		return null;
	}
}

/** "30s" / "1.5s" (google.rpc.RetryInfo.retryDelay) → seconds. */
function durationSeconds(v: unknown): number | null {
	if (typeof v !== 'string') return null;
	const m = /^\s*(\d+(?:\.\d+)?)s\s*$/.exec(v);
	return m ? Number(m[1]) : null;
}

/** Seconds to wait as stated in one parsed error body, or null. */
function secondsFromBody(body: Record<string, unknown>): number | null {
	const inner = asObject(body.error);
	const candidates = [
		inner?.retry_after_seconds,
		body.retry_after_seconds,
		inner?.retry_after,
		body.retry_after
	];
	for (const c of candidates) {
		const n = numeric(c);
		if (n !== null) return n;
	}
	const details = inner?.details ?? body.details;
	if (Array.isArray(details)) {
		for (const d of details) {
			const n = durationSeconds(asObject(d)?.retryDelay);
			if (n !== null) return n;
		}
	}
	return null;
}

/**
 * Wait (ms) stated in the error body. SDKs keep the body in different places: openai v7 `APIError.error`
 * is the whole body (normalized to `{ error: … }`), older openai versions keep only the inner `error`
 * object, Anthropic `APIError.error` is the whole body, Gemini `ApiError` only has a message holding
 * the JSON body. All of these are tried.
 */
export function bodyRetryAfterMs(err: unknown): number | null {
	const e = asObject(err);
	if (!e) return null;
	const bodies = [
		asObject(e.error),
		asObject(e.body),
		asObject(asObject(e.response)?.data),
		jsonInMessage(e.message)
	];
	for (const b of bodies) {
		if (!b) continue;
		const s = secondsFromBody(b);
		if (s !== null) return s * 1000;
	}
	return null;
}

/** Server-specified wait for this error (headers, then body on 429/503), or null. */
export function serverRetryAfter(
	err: unknown,
	now = Date.now()
): { ms: number; source: WaitSource } | null {
	const h = headerRetryAfter(err, now);
	if (h) return h;
	const status = errorStatus(err);
	if (status === 429 || status === 503) {
		const ms = bodyRetryAfterMs(err);
		if (ms !== null) return { ms, source: 'body' };
	}
	return null;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(abortReason(signal));
		const t = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(t);
			reject(abortReason(signal));
		};
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

function abortReason(signal?: AbortSignal): Error {
	const r: unknown = signal?.reason;
	return r instanceof Error ? r : abortError();
}

export function abortError(): Error {
	const e = new Error('Aborted');
	e.name = 'AbortError';
	return e;
}

export interface RetryPlan {
	ms: number;
	source: WaitSource;
	/** The server asked for a specific wait (before jitter). */
	serverMs: number | null;
}

/** How long to wait before retry number `attempt + 1`. Server-specified waits are not capped here. */
export function planRetry(attempt: number, opts: RetryOptions, err?: unknown): RetryPlan {
	const rnd = opts.random ?? Math.random;
	const hinted = err === undefined ? null : serverRetryAfter(err, (opts.now ?? Date.now)());
	if (hinted) {
		return {
			ms: Math.round(hinted.ms * (1 + rnd() * 0.1)),
			source: hinted.source,
			serverMs: hinted.ms
		};
	}
	const base = opts.baseMs ?? 1000;
	const max = opts.maxMs ?? 60_000;
	const cap = Math.min(max, base * 2 ** attempt);
	return { ms: Math.floor(cap / 2 + rnd() * (cap / 2)), source: 'backoff', serverMs: null }; // "equal jitter"
}

/** Wait in ms before retry number `attempt + 1` (see planRetry). */
export function backoffDelay(attempt: number, opts: RetryOptions, err?: unknown): number {
	return planRetry(attempt, opts, err).ms;
}

export async function withRetry<T>(
	fn: (attempt: number) => Promise<T>,
	opts: RetryOptions = {}
): Promise<T> {
	const defaults = retryDefaults();
	const retries = opts.retries ?? defaults.retries;
	const rateLimitRetries = Math.max(retries, opts.rateLimitRetries ?? defaults.rateLimitRetries);
	const maxWaitMs = opts.maxWaitMs ?? defaults.maxWaitMs;
	const sleep = opts.sleep ?? abortableSleep;
	const meta = opts.meta;
	for (let attempt = 0; ; attempt++) {
		if (opts.signal?.aborted) throw abortReason(opts.signal);
		if (attempt > 0) markAttempt('retry');
		try {
			const out = await fn(attempt);
			if (meta) meta.httpStatus = 200;
			return out;
		} catch (err) {
			const status = errorStatus(err);
			if (meta) meta.httpStatus = status ?? null;
			noteAttemptError(err instanceof Error ? err.message : String(err), { onlyIfEmpty: true });
			if (opts.signal?.aborted || !isRetryable(err) || (opts.canRetry && !opts.canRetry())) {
				throw err;
			}
			const plan = planRetry(attempt, opts, err);
			const rateLimited = plan.serverMs !== null && (status === 429 || status === 503);
			if (attempt >= (rateLimited ? rateLimitRetries : retries)) throw err;
			if (plan.serverMs !== null && plan.serverMs > maxWaitMs) {
				throw new RetryWaitTooLongError(plan.serverMs, maxWaitMs, status, err);
			}
			const ms = Math.min(plan.ms, maxWaitMs); // jitter never pushes a wait past the cap
			if (meta) meta.retries++;
			const t0 = Date.now();
			try {
				await sleep(ms, opts.signal);
				if (meta) meta.retryWaitMs += ms;
			} catch (e) {
				if (meta) meta.retryWaitMs += Date.now() - t0;
				throw e;
			}
		}
	}
}
