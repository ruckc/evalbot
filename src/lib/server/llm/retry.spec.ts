import { describe, expect, it, vi } from 'vitest';
import {
	backoffDelay,
	bodyRetryAfterMs,
	isRetryable,
	planRetry,
	retryAfterMs,
	RetryWaitTooLongError,
	serverRetryAfter,
	withRetry
} from './retry';
import { newCallMeta } from './types';

const httpErr = (status: number, headers?: Record<string, string>) =>
	Object.assign(new Error(`HTTP ${status}`), {
		status,
		headers: headers ? new Headers(headers) : undefined
	});

describe('isRetryable', () => {
	it('classifies statuses and network errors', () => {
		expect(isRetryable(httpErr(429))).toBe(true);
		expect(isRetryable(httpErr(503))).toBe(true);
		expect(isRetryable(httpErr(400))).toBe(false);
		expect(isRetryable(httpErr(401))).toBe(false);
		expect(isRetryable(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBe(true);
		expect(isRetryable(Object.assign(new TypeError('fetch failed'), {}))).toBe(true);
		expect(isRetryable(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe(false);
	});
});

describe('retryAfterMs / backoffDelay', () => {
	it('reads retry-after seconds and retry-after-ms', () => {
		expect(retryAfterMs(httpErr(429, { 'retry-after': '3' }))).toBe(3000);
		expect(retryAfterMs(httpErr(429, { 'retry-after-ms': '150' }))).toBe(150);
		expect(retryAfterMs(httpErr(429))).toBeNull();
	});
	it('uses exponential backoff with jitter when no hint', () => {
		const opts = { baseMs: 100, maxMs: 10_000, random: () => 0.5 };
		expect(backoffDelay(0, opts)).toBe(75);
		expect(backoffDelay(3, opts)).toBe(600);
		expect(backoffDelay(20, opts)).toBe(7500);
		expect(
			backoffDelay(0, { ...opts, random: () => 0 }, httpErr(429, { 'retry-after': '2' }))
		).toBe(2000);
	});
});

describe('withRetry', () => {
	it('retries transient errors then succeeds', async () => {
		const sleep = vi.fn().mockResolvedValue(undefined);
		const fn = vi
			.fn()
			.mockRejectedValueOnce(httpErr(429))
			.mockRejectedValueOnce(httpErr(500))
			.mockResolvedValue('ok');
		await expect(withRetry(fn, { sleep })).resolves.toBe('ok');
		expect(fn).toHaveBeenCalledTimes(3);
		expect(sleep).toHaveBeenCalledTimes(2);
	});
	it('does not retry permanent errors or when vetoed', async () => {
		const sleep = vi.fn().mockResolvedValue(undefined);
		await expect(withRetry(vi.fn().mockRejectedValue(httpErr(400)), { sleep })).rejects.toThrow(
			'HTTP 400'
		);
		const fn = vi.fn().mockRejectedValue(httpErr(503));
		await expect(withRetry(fn, { sleep, canRetry: () => false })).rejects.toThrow('HTTP 503');
		expect(fn).toHaveBeenCalledTimes(1);
	});
	it('gives up after the retry limit', async () => {
		const fn = vi.fn().mockRejectedValue(httpErr(503));
		await expect(withRetry(fn, { retries: 2, sleep: async () => {} })).rejects.toThrow();
		expect(fn).toHaveBeenCalledTimes(3);
	});
});

// ---------- server-specified waits (headers, JSON body), caps, limits, abort ----------

const err429 = (props: Record<string, unknown>, headers?: Record<string, string>) =>
	Object.assign(new Error('HTTP 429'), {
		status: 429,
		headers: headers ? new Headers(headers) : undefined,
		...props
	});

describe('serverRetryAfter', () => {
	it('prefers retry-after-ms, then retry-after, then the body', () => {
		const body = { error: { error: { retry_after_seconds: 7 } } };
		expect(serverRetryAfter(err429(body, { 'retry-after-ms': '150', 'retry-after': '3' }))).toEqual(
			{ ms: 150, source: 'retry-after-ms' }
		);
		expect(serverRetryAfter(err429(body, { 'retry-after': '3' }))).toEqual({
			ms: 3000,
			source: 'retry-after'
		});
		expect(serverRetryAfter(err429(body))).toEqual({ ms: 7000, source: 'body' });
		expect(serverRetryAfter(err429({}))).toBeNull();
	});
	it('parses retry-after as an HTTP date', () => {
		const now = Date.parse('2026-01-01T00:00:00Z');
		const e = err429({}, { 'retry-after': 'Thu, 01 Jan 2026 00:00:05 GMT' });
		expect(serverRetryAfter(e, now)).toEqual({ ms: 5000, source: 'retry-after' });
	});
	it('reads every supported body shape, numbers or numeric strings', () => {
		// openai v7: APIError.error is the whole body
		expect(bodyRetryAfterMs(err429({ error: { error: { retry_after_seconds: 2 } } }))).toBe(2000);
		// older openai: APIError.error is the inner error object
		expect(bodyRetryAfterMs(err429({ error: { retry_after_seconds: '2.5' } }))).toBe(2500);
		// top-level retry_after_seconds / error.retry_after
		expect(bodyRetryAfterMs(err429({ body: { retry_after_seconds: 4 } }))).toBe(4000);
		expect(bodyRetryAfterMs(err429({ error: { error: { retry_after: ' 3 ' } } }))).toBe(3000);
		// error.retry_after_seconds wins over the others
		expect(
			bodyRetryAfterMs(
				err429({ error: { retry_after_seconds: 9, error: { retry_after_seconds: 1 } } })
			)
		).toBe(1000);
		// JSON inside the message (Gemini ApiError, plain errors), incl. google.rpc.RetryInfo
		expect(
			bodyRetryAfterMs(new Error('429 Too Many Requests {"error":{"retry_after_seconds":6}}'))
		).toBe(6000);
		expect(
			bodyRetryAfterMs(
				new Error(
					JSON.stringify({ error: { code: 429, details: [{ '@type': 'x', retryDelay: '12s' }] } })
				)
			)
		).toBe(12000);
		// junk is ignored
		expect(bodyRetryAfterMs(err429({ error: { error: { retry_after_seconds: 'soon' } } }))).toBe(
			null
		);
		expect(bodyRetryAfterMs(err429({ error: { error: { retry_after_seconds: -1 } } }))).toBe(null);
	});
	it('reads the body only for 429/503', () => {
		const body = { error: { error: { retry_after_seconds: 2 } } };
		expect(serverRetryAfter(Object.assign(err429(body), { status: 503 }))?.ms).toBe(2000);
		expect(serverRetryAfter(Object.assign(err429(body), { status: 500 }))).toBeNull();
	});
	it('adds 0–10% jitter to server-specified waits', () => {
		const e = err429({ error: { error: { retry_after_seconds: 2 } } });
		expect(planRetry(0, { random: () => 0 }, e)).toEqual({
			ms: 2000,
			source: 'body',
			serverMs: 2000
		});
		expect(planRetry(0, { random: () => 0.999999 }, e).ms).toBe(2200);
	});
});

describe('withRetry with server-specified waits', () => {
	const bodyErr = (secs: unknown) => err429({ error: { error: { retry_after_seconds: secs } } });

	it('waits as told and records retries + wait in meta', async () => {
		const sleep = vi.fn().mockResolvedValue(undefined);
		const meta = newCallMeta();
		const fn = vi.fn().mockRejectedValueOnce(bodyErr('2')).mockResolvedValue('ok');
		await expect(withRetry(fn, { sleep, random: () => 0, meta })).resolves.toBe('ok');
		expect(sleep).toHaveBeenCalledWith(2000, undefined);
		expect(meta).toMatchObject({ retries: 1, retryWaitMs: 2000, httpStatus: 200 });
	});
	it('fails clearly when the server asks for more than the cap', async () => {
		const sleep = vi.fn().mockResolvedValue(undefined);
		const meta = newCallMeta();
		const p = withRetry(vi.fn().mockRejectedValue(bodyErr(600)), {
			sleep,
			maxWaitMs: 300_000,
			meta
		});
		await expect(p).rejects.toBeInstanceOf(RetryWaitTooLongError);
		await expect(p).rejects.toThrow(/Provider asked to retry after 600 s, above the limit/);
		expect(sleep).not.toHaveBeenCalled();
		expect(meta.httpStatus).toBe(429);
		expect(isRetryable(await p.catch((e: unknown) => e))).toBe(false);
	});
	it('reads the cap from EVALBOT_MAX_RETRY_WAIT_SECONDS', async () => {
		vi.stubEnv('EVALBOT_MAX_RETRY_WAIT_SECONDS', '1');
		try {
			await expect(
				withRetry(vi.fn().mockRejectedValue(bodyErr(2)), { sleep: async () => {} })
			).rejects.toThrow(/above the limit of 1 s/);
		} finally {
			vi.unstubAllEnvs();
		}
	});
	it('gives rate-limited 429s more attempts than generic errors', async () => {
		const sleep = async () => {};
		const limited = vi.fn().mockRejectedValue(bodyErr(1));
		await expect(withRetry(limited, { sleep, retries: 2, rateLimitRetries: 5 })).rejects.toThrow(
			'HTTP 429'
		);
		expect(limited).toHaveBeenCalledTimes(6);
		const plain = vi.fn().mockRejectedValue(err429({}));
		await expect(withRetry(plain, { sleep, retries: 2, rateLimitRetries: 5 })).rejects.toThrow(
			'HTTP 429'
		);
		expect(plain).toHaveBeenCalledTimes(3);
		// defaults: 8 for server-specified 429 waits, 4 otherwise
		const d = vi.fn().mockRejectedValue(bodyErr(0));
		await expect(withRetry(d, { sleep })).rejects.toThrow();
		expect(d).toHaveBeenCalledTimes(9);
		const g = vi.fn().mockRejectedValue(httpErr(500));
		await expect(withRetry(g, { sleep })).rejects.toThrow();
		expect(g).toHaveBeenCalledTimes(5);
	});
	it('aborts promptly during a long wait', async () => {
		const ac = new AbortController();
		const meta = newCallMeta();
		const fn = vi.fn().mockRejectedValue(bodyErr(60));
		const t0 = Date.now();
		const p = withRetry(fn, { signal: ac.signal, meta });
		setTimeout(() => ac.abort(), 30);
		await expect(p).rejects.toMatchObject({ name: 'AbortError' });
		expect(Date.now() - t0).toBeLessThan(1000);
		expect(fn).toHaveBeenCalledTimes(1);
		expect(meta.retries).toBe(1);
		expect(meta.retryWaitMs).toBeLessThan(1000);
	});
});
