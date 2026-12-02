import { describe, expect, it, vi } from 'vitest';
import { backoffDelay, isRetryable, retryAfterMs, withRetry } from './retry';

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
