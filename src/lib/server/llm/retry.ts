/** Retry transient LLM API failures (429, 5xx, network) with exponential backoff + full jitter. */

export interface RetryOptions {
	retries?: number; // additional attempts after the first (default 4)
	baseMs?: number; // default 1000
	maxMs?: number; // default 60_000
	signal?: AbortSignal;
	/** Extra veto, e.g. "don't retry once streaming output was emitted". */
	canRetry?: () => boolean;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	random?: () => number;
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
	if (isAbortError(err)) return false;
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

/** Parse retry-after / retry-after-ms from an SDK error's headers. */
export function retryAfterMs(err: unknown, now = Date.now()): number | null {
	if (!err || typeof err !== 'object') return null;
	const headers =
		(err as { headers?: unknown }).headers ??
		(err as { response?: { headers?: unknown } }).response?.headers;
	const ms = headerValue(headers, 'retry-after-ms');
	if (ms && Number.isFinite(Number(ms))) return Math.max(0, Number(ms));
	const ra = headerValue(headers, 'retry-after');
	if (!ra) return null;
	const secs = Number(ra);
	if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
	const date = Date.parse(ra);
	if (Number.isFinite(date)) return Math.max(0, date - now);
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

export function backoffDelay(attempt: number, opts: RetryOptions, err?: unknown): number {
	const base = opts.baseMs ?? 1000;
	const max = opts.maxMs ?? 60_000;
	const rnd = opts.random ?? Math.random;
	const hinted = err === undefined ? null : retryAfterMs(err);
	if (hinted !== null) return Math.min(hinted + Math.floor(rnd() * 250), max);
	const cap = Math.min(max, base * 2 ** attempt);
	return Math.floor(cap / 2 + rnd() * (cap / 2)); // "equal jitter"
}

export async function withRetry<T>(
	fn: (attempt: number) => Promise<T>,
	opts: RetryOptions = {}
): Promise<T> {
	const retries = opts.retries ?? 4;
	const sleep = opts.sleep ?? abortableSleep;
	for (let attempt = 0; ; attempt++) {
		if (opts.signal?.aborted) throw abortReason(opts.signal);
		try {
			return await fn(attempt);
		} catch (err) {
			if (
				attempt >= retries ||
				opts.signal?.aborted ||
				!isRetryable(err) ||
				(opts.canRetry && !opts.canRetry())
			) {
				throw err;
			}
			await sleep(backoffDelay(attempt, opts, err), opts.signal);
		}
	}
}
