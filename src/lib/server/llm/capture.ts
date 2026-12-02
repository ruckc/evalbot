/**
 * Raw HTTP payload capture (diagnostics). Every SDK client is given `captureFetch(...)` as its
 * `fetch`; while a logical request runs inside `runWithCapture(scope, …)` (see requestLog.trackRequest)
 * each HTTP exchange is recorded into that scope: method, redacted URL, request headers minus
 * credentials, request body, status, response headers, response body (a clone, read in the background
 * — streams are tee'd by `Response.clone()`, so the caller sees exactly what it would have), timings
 * and transport errors. Outside a scope the wrapper is a plain pass-through.
 *
 * Attempt attribution: the first exchange of a scope is 'initial'; code that re-sends marks the next
 * exchange with `markAttempt('retry' | 'repair' | 'fallback')` (unmarked later exchanges count as
 * 'retry'). `noteAttemptError` attaches our own error (e.g. invalid JSON / schema validation) to the
 * latest exchange.
 *
 * Capture never changes behaviour: every capture step is wrapped and failures are swallowed.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { LlmPayload } from '#lib/types';

export type PayloadReason = LlmPayload['reason'];

/** Per-body storage limit; longer bodies are cut (the original size is kept). */
export const MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface CapturedExchange {
	attempt: number;
	reason: PayloadReason;
	method: string;
	url: string;
	requestHeaders: Record<string, string>;
	requestBody: string | null;
	requestBytes: number;
	responseStatus: number | null;
	responseHeaders: Record<string, string>;
	/** Response body chunks read so far (decoded when the scope is persisted). */
	responseChunks: Uint8Array[];
	responseKeptBytes: number;
	responseBytes: number;
	responseRead: boolean;
	error: string | null;
	startedAt: string;
	durationMs: number | null;
	truncated: boolean;
	/** Secrets to scrub from the response text when it is decoded. */
	secrets: string[];
	/** Resolves once the response body was read to the end (or failed). Never rejects. */
	done: Promise<void>;
}

export interface CaptureScope {
	exchanges: CapturedExchange[];
	nextReason: PayloadReason | null;
}

// Singletons on globalThis (like db.ts): if the module is ever loaded twice (dev-mode SSR module graph,
// HMR), every copy must share one AsyncLocalStorage — otherwise a scope entered through one copy is
// invisible to the captureFetch of another and nothing is captured.
const ALS_KEY = Symbol.for('evalbot.capture.als');
const STATS_KEY = Symbol.for('evalbot.capture.fetchStats');

/** How often a captureFetch ran inside / outside a capture scope since start (diagnostics). */
export interface CaptureFetchStats {
	inScope: number;
	outOfScope: number;
}

type G = typeof globalThis & {
	[ALS_KEY]?: AsyncLocalStorage<CaptureScope>;
	[STATS_KEY]?: CaptureFetchStats;
};

function sharedAls(): AsyncLocalStorage<CaptureScope> {
	const g = globalThis as G;
	return (g[ALS_KEY] ??= new AsyncLocalStorage<CaptureScope>());
}

function sharedStats(): CaptureFetchStats {
	const g = globalThis as G;
	return (g[STATS_KEY] ??= { inScope: 0, outOfScope: 0 });
}

const als = sharedAls();

/** The process-wide AsyncLocalStorage behind capture scopes (exported for tests). */
export function captureStorage(): AsyncLocalStorage<CaptureScope> {
	return als;
}

/** A snapshot of the captureFetch call counters. */
export function captureFetchStats(): CaptureFetchStats {
	return { ...sharedStats() };
}

export function newCaptureScope(): CaptureScope {
	return { exchanges: [], nextReason: null };
}

/** Run `fn` with `scope` as the current capture scope (null → no capture, even inside an outer scope). */
export function runWithCapture<T>(scope: CaptureScope | null, fn: () => T): T {
	return scope ? als.run(scope, fn) : als.exit(fn);
}

export function currentScope(): CaptureScope | undefined {
	return als.getStore();
}

/** The next HTTP exchange of the current request is a retry / repair / fallback. */
export function markAttempt(reason: PayloadReason): void {
	const s = als.getStore();
	if (s) s.nextReason = reason;
}

/**
 * Attach our error to the latest exchange of the current request (e.g. the model text failed JSON
 * parsing). `onlyIfEmpty` keeps an error already recorded (transport error, earlier note).
 */
export function noteAttemptError(message: string, opts: { onlyIfEmpty?: boolean } = {}): void {
	try {
		const ex = als.getStore()?.exchanges.at(-1);
		if (!ex || !message) return;
		if (ex.error) {
			if (opts.onlyIfEmpty || ex.error.includes(message)) return;
			ex.error = `${ex.error}\n${message}`;
		} else ex.error = message;
		ex.error = scrub(ex.error, ex.secrets);
	} catch {
		/* never break the LLM path */
	}
}

// ---------------------------------------------------------------- redaction

const DROP_HEADERS = new Set([
	'authorization',
	'proxy-authorization',
	'x-api-key',
	'x-goog-api-key',
	'api-key',
	'cookie',
	'set-cookie'
]);
const SECRET_NAME = /key|token|secret|password|passwd|auth|credential/i;

/**
 * Header map (lower-cased names) without credentials. Request headers also lose anything whose name
 * looks secret (key/token/secret/auth…); response headers only lose cookies, so rate-limit headers
 * such as `x-ratelimit-remaining-tokens` stay visible.
 */
export function redactHeaders(
	headers: HeadersInit | Headers | null | undefined,
	kind: 'request' | 'response' = 'request'
): Record<string, string> {
	const out: Record<string, string> = {};
	if (!headers) return out;
	const h = headers instanceof Headers ? headers : new Headers(headers);
	for (const [k, v] of h) {
		const name = k.toLowerCase();
		if (DROP_HEADERS.has(name)) continue;
		if (kind === 'request' && SECRET_NAME.test(name)) continue;
		out[name] = v;
	}
	return out;
}

const SECRET_PARAM = /key|token|secret|password|passwd|auth|credential|signature|^sig$|session/i;

/** URL with credentials removed: user-info dropped, secret-looking query params → REDACTED. */
export function redactUrl(raw: string): string {
	let u: URL;
	try {
		u = new URL(raw);
	} catch {
		return raw.replace(/([?&][^=&#]*(?:key|token|secret)[^=&#]*=)[^&#]*/gi, '$1REDACTED');
	}
	u.username = '';
	u.password = '';
	for (const name of [...new Set(u.searchParams.keys())]) {
		if (SECRET_PARAM.test(name)) u.searchParams.set(name, 'REDACTED');
	}
	return u.toString();
}

/** Base URL safe to export: no user-info, query or fragment. */
export function safeBaseUrl(raw: string | null | undefined): string | null {
	if (!raw) return null;
	try {
		const u = new URL(raw);
		return `${u.protocol}//${u.host}${u.pathname}`;
	} catch {
		return null;
	}
}

/** Replace every occurrence of a known secret (≥ 8 chars) with [REDACTED]. */
export function scrub(text: string, secrets: string[]): string {
	let out = text;
	for (const s of secrets)
		if (s.length >= 8 && out.includes(s)) out = out.split(s).join('[REDACTED]');
	return out;
}

// ---------------------------------------------------------------- body helpers

const enc = new TextEncoder();

function cutText(text: string): { text: string; bytes: number; truncated: boolean } {
	const buf = enc.encode(text);
	if (buf.byteLength <= MAX_BODY_BYTES) return { text, bytes: buf.byteLength, truncated: false };
	return {
		text: new TextDecoder().decode(buf.subarray(0, MAX_BODY_BYTES)),
		bytes: buf.byteLength,
		truncated: true
	};
}

function requestBodyOf(body: unknown): { text: string | null; bytes: number; truncated: boolean } {
	if (body === undefined || body === null) return { text: null, bytes: 0, truncated: false };
	if (typeof body === 'string') return cutText(body);
	if (body instanceof URLSearchParams) return cutText(body.toString());
	if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
		const view =
			body instanceof ArrayBuffer
				? new Uint8Array(body)
				: new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
		return {
			text: new TextDecoder().decode(view.subarray(0, MAX_BODY_BYTES)),
			bytes: view.byteLength,
			truncated: view.byteLength > MAX_BODY_BYTES
		};
	}
	const kind = (body as { constructor?: { name?: string } }).constructor?.name ?? typeof body;
	return { text: `[${kind} body not captured]`, bytes: 0, truncated: false };
}

/** Decoded response text of an exchange (secrets scrubbed). */
export function responseText(ex: CapturedExchange): string | null {
	if (!ex.responseRead && ex.responseChunks.length === 0) return null;
	const all = new Uint8Array(ex.responseKeptBytes);
	let off = 0;
	for (const c of ex.responseChunks) {
		all.set(c, off);
		off += c.byteLength;
	}
	return scrub(new TextDecoder().decode(all), ex.secrets);
}

function errorText(err: unknown): string {
	if (!(err instanceof Error)) return String(err);
	const parts = [`${err.name}: ${err.message}`];
	let c: unknown = err.cause;
	for (let i = 0; c && i < 4; i++) {
		if (c instanceof Error) {
			const code = (c as { code?: unknown }).code;
			parts.push(`${c.name}: ${c.message}${typeof code === 'string' ? ` (${code})` : ''}`);
			c = c.cause;
		} else {
			parts.push(typeof c === 'string' ? c : JSON.stringify(c));
			break;
		}
	}
	return parts.join(' ← ');
}

// ---------------------------------------------------------------- fetch wrapper

export interface CaptureFetchOptions {
	/** Exact secret values (API keys) to scrub wherever they appear. */
	secrets?: (string | null | undefined)[];
	/**
	 * @google/genai only installs its no-timeout undici dispatcher when no custom fetch is given; set
	 * this so the wrapper adds the same dispatcher and long generations keep working unchanged.
	 */
	noTimeoutDispatcher?: boolean;
}

const UNDICI_DISPATCHER = Symbol.for('undici.globalDispatcher.1');

/** Same as @google/genai's createUndiciNoTimeoutDispatcher (headers/body timeouts off). */
const noTimeoutDispatcher = {
	dispatch(opts: object, handler: unknown) {
		const g = globalThis as unknown as Record<
			symbol,
			{ dispatch?: (o: object, h: unknown) => boolean }
		>;
		let d = g[UNDICI_DISPATCHER];
		if (!d && typeof Headers !== 'undefined') {
			new Headers(); // triggers Node's lazy undici initialisation
			d = g[UNDICI_DISPATCHER];
		}
		if (!d || typeof d.dispatch !== 'function')
			throw new Error('Undici globalDispatcher is not available.');
		return d.dispatch({ ...opts, headersTimeout: 0, bodyTimeout: 0 }, handler);
	}
};

type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** A `fetch` for SDK clients that records exchanges into the current capture scope. */
export function captureFetch(opts: CaptureFetchOptions = {}): FetchFn {
	const secrets = [
		...new Set(
			(opts.secrets ?? []).filter((s): s is string => typeof s === 'string' && s.length >= 8)
		)
	];
	return async (input, init) => {
		if (
			opts.noTimeoutDispatcher &&
			typeof process !== 'undefined' &&
			!(init && 'dispatcher' in init)
		) {
			init = { ...init, dispatcher: noTimeoutDispatcher } as RequestInit;
		}
		const scope = als.getStore();
		const stats = sharedStats();
		if (!scope) {
			stats.outOfScope++;
			return globalThis.fetch(input, init);
		}
		stats.inScope++;
		let ex: CapturedExchange | null;
		let settle: () => void = () => {};
		const t0 = performance.now();
		try {
			ex = beginExchange(scope, input, init, secrets, (fn) => (settle = fn));
		} catch {
			ex = null;
		}
		let res: Response;
		try {
			res = await globalThis.fetch(input, init);
		} catch (err) {
			if (ex) {
				try {
					ex.durationMs = Math.round(performance.now() - t0);
					ex.error = scrub(errorText(err), secrets);
				} catch {
					/* ignore */
				}
				settle();
			}
			throw err;
		}
		if (ex) {
			try {
				recordResponse(ex, res, t0, settle);
			} catch {
				settle();
			}
		}
		return res;
	};
}

function beginExchange(
	scope: CaptureScope,
	input: RequestInfo | URL,
	init: RequestInit | undefined,
	secrets: string[],
	onSettle: (fn: () => void) => void
): CapturedExchange {
	const isReq = typeof Request !== 'undefined' && input instanceof Request;
	const url = isReq ? input.url : input instanceof URL ? input.toString() : (input as string);
	const method = (init?.method ?? (isReq ? input.method : 'GET')).toUpperCase();
	const headers = new Headers(isReq ? input.headers : undefined);
	if (init?.headers) for (const [k, v] of new Headers(init.headers)) headers.set(k, v);
	const body =
		init?.body !== undefined && init.body !== null
			? requestBodyOf(init.body)
			: isReq && input.body
				? { text: '[Request body not captured]', bytes: 0, truncated: false }
				: requestBodyOf(null);
	const reqHeaders = redactHeaders(headers);
	for (const k of Object.keys(reqHeaders)) reqHeaders[k] = scrub(reqHeaders[k], secrets);
	const reason: PayloadReason =
		scope.nextReason ?? (scope.exchanges.length === 0 ? 'initial' : 'retry');
	scope.nextReason = null;
	let resolve!: () => void;
	const done = new Promise<void>((r) => (resolve = r));
	onSettle(resolve);
	const ex: CapturedExchange = {
		attempt: scope.exchanges.length + 1,
		reason,
		method,
		url: scrub(redactUrl(url), secrets),
		requestHeaders: reqHeaders,
		requestBody: body.text === null ? null : scrub(body.text, secrets),
		requestBytes: body.bytes,
		responseStatus: null,
		responseHeaders: {},
		responseChunks: [],
		responseKeptBytes: 0,
		responseBytes: 0,
		responseRead: false,
		error: null,
		startedAt: new Date().toISOString(),
		durationMs: null,
		truncated: body.truncated,
		secrets,
		done
	};
	scope.exchanges.push(ex);
	return ex;
}

function recordResponse(ex: CapturedExchange, res: Response, t0: number, settle: () => void): void {
	ex.responseStatus = res.status;
	const headers = redactHeaders(res.headers, 'response');
	for (const k of Object.keys(headers)) headers[k] = scrub(headers[k], ex.secrets);
	ex.responseHeaders = headers;
	if (!res.body) {
		ex.responseRead = true;
		ex.durationMs = Math.round(performance.now() - t0);
		settle();
		return;
	}
	// clone() tees the body: the caller's stream is untouched; we drain our branch in the background.
	const reader = res.clone().body!.getReader();
	void (async () => {
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value) continue;
				ex.responseBytes += value.byteLength;
				const room = MAX_BODY_BYTES - ex.responseKeptBytes;
				if (room > 0) {
					const part = value.byteLength <= room ? value : value.subarray(0, room);
					ex.responseChunks.push(part);
					ex.responseKeptBytes += part.byteLength;
				}
				if (value.byteLength > room) ex.truncated = true;
			}
		} catch (err) {
			const msg = `Response body read failed: ${scrub(errorText(err), ex.secrets)}`;
			ex.error = ex.error ? `${ex.error}\n${msg}` : msg;
		} finally {
			ex.responseRead = true;
			ex.durationMs = Math.round(performance.now() - t0);
			settle();
		}
	})();
}

/**
 * Wait (at most `timeoutMs`) for every exchange of a scope to finish reading its body. Exchanges still
 * reading after that are stored as they are, with a note.
 */
export async function settleScope(scope: CaptureScope, timeoutMs = 30_000): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const all = Promise.all(scope.exchanges.map((e) => e.done));
	const timeout = new Promise<'timeout'>(
		(r) => (timer = setTimeout(() => r('timeout'), timeoutMs))
	);
	const r = await Promise.race([all, timeout]);
	clearTimeout(timer);
	if (r === 'timeout') {
		for (const ex of scope.exchanges) {
			if (!ex.responseRead && ex.responseStatus !== null) {
				const note = `Response body still streaming after ${Math.round(timeoutMs / 1000)} s; stored partially`;
				ex.error = ex.error ? `${ex.error}\n${note}` : note;
				ex.truncated = true;
			}
		}
	}
}

/** An excerpt of model output for error messages (first ~2 KB). */
export function excerpt(text: string, max = 2048): string {
	if (!text) return '(empty response)';
	return text.length > max ? `${text.slice(0, max)}… [${text.length - max} more chars]` : text;
}
