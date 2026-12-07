// LLM request log (Activity tab): one row per logical LLM request (a structured call or one chat round,
// including retries), with token usage. Logging never breaks an LLM call: DB errors are only printed.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SQLInputValue } from 'node:sqlite';
import type {
	CaptureDecision,
	DiagnosticsSettings,
	JudgeConfig,
	LlmPayload,
	LlmPurpose,
	LlmRequestLog,
	ProviderKind,
	TokenUsage,
	UsageTotals
} from '#lib/types';
import pkg from '../../../package.json';
import { db } from './db';
import { publishGlobal } from './events';
import { recordCaptureDecision } from './captureDiagnostics';
import * as repo from './repo';
import { newCallMeta, type CallMeta, type LlmClient } from './llm/types';
import { errorStatus, isAbortError } from './llm/retry';
import {
	newCaptureScope,
	noteAttemptError,
	runWithCapture,
	safeBaseUrl,
	settleScope,
	type CaptureScope
} from './llm/capture';
import {
	DEFAULT_DIAGNOSTICS,
	invalidatePayloadTotal,
	listPayloads,
	shouldKeep,
	storePayloads,
	type CaptureOutcome
} from './payloads';

export interface RequestContext {
	purpose: LlmPurpose;
	providerId: string | null;
	providerLabel: string;
	providerKind: ProviderKind;
	model: string;
	judgeId?: string | null;
	judgeLabel?: string | null;
	rubricId?: string | null;
	documentId?: string | null;
	criterionId?: string | null;
}

/**
 * Ids of the JudgeConfig shapes used for the assistant (engine/common ASSISTANT_CLIENT_ID) and the
 * screening model (engine/screening SCREENING_CLIENT_ID); logged as "no judge".
 */
const NON_JUDGE_IDS = new Set(['assistant', 'screening']);

/** Context for a call made with a judge (or the assistant, which has the JudgeConfig shape). */
export function judgeContext(
	judge: JudgeConfig,
	purpose: LlmPurpose,
	extra: Pick<RequestContext, 'rubricId' | 'documentId' | 'criterionId'> = {}
): RequestContext {
	const isJudge = !NON_JUDGE_IDS.has(judge.id);
	return {
		purpose,
		providerId: judge.providerId,
		providerLabel: providerLabelOf(judge.providerId, judge.provider),
		providerKind: judge.provider,
		model: judge.model,
		judgeId: isJudge ? judge.id : null,
		judgeLabel: isJudge ? judge.label : null,
		...extra
	};
}

function providerLabelOf(providerId: string | null, kind: ProviderKind): string {
	try {
		const p = providerId ? repo.getProvider(providerId) : undefined;
		if (p) return p.label;
	} catch {
		/* fall through */
	}
	return kind;
}

// ---------- retention ----------

const DEFAULT_MAX_ROWS = 50_000;
const PRUNE_EVERY = 500;
let insertsSincePrune = 0;

export function maxLogRows(): number {
	const v = Number(process.env.EVALBOT_REQUEST_LOG_MAX);
	return Number.isFinite(v) && v >= 1 ? Math.floor(v) : DEFAULT_MAX_ROWS;
}

/** Keep only the most recent `max` rows. Returns the number deleted. */
export function pruneRequests(max = maxLogRows()): number {
	const r = db()
		.prepare(
			`DELETE FROM llm_requests WHERE id IN
			 (SELECT id FROM llm_requests ORDER BY started_at DESC, id DESC LIMIT -1 OFFSET ?)`
		)
		.run(max);
	if (Number(r.changes) > 0) invalidatePayloadTotal(); // payloads go with their request (cascade)
	return Number(r.changes);
}

/** On startup: rows left 'running' by a previous process become errors. Returns how many. */
export function failInterruptedRequests(): number {
	const r = db()
		.prepare(
			`UPDATE llm_requests SET status = 'error', error = 'Interrupted', finished_at = COALESCE(finished_at, ?)
			 WHERE status = 'running'`
		)
		.run(new Date().toISOString());
	return Number(r.changes);
}

// ---------- writes ----------

function publishRow(id: string): void {
	const row = getRequest(id);
	if (row) publishGlobal({ type: 'request', request: row });
}

/** Insert a 'running' row and publish it. Returns its id (also when the DB write failed). */
export function startRequest(ctx: RequestContext): { id: string; t0: number } {
	const id = randomUUID();
	const t0 = Date.now();
	try {
		db()
			.prepare(
				`INSERT INTO llm_requests (id, started_at, purpose, provider_id, provider_label, provider_kind, model,
				 judge_id, judge_label, rubric_id, document_id, criterion_id, status)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running')`
			)
			.run(
				id,
				new Date(t0).toISOString(),
				ctx.purpose,
				ctx.providerId,
				ctx.providerLabel,
				ctx.providerKind,
				ctx.model,
				ctx.judgeId ?? null,
				ctx.judgeLabel ?? null,
				ctx.rubricId ?? null,
				ctx.documentId ?? null,
				ctx.criterionId ?? null
			);
		if (++insertsSincePrune >= PRUNE_EVERY) {
			insertsSincePrune = 0;
			pruneRequests();
		}
		publishRow(id);
	} catch (e) {
		console.error('[requestLog] insert failed', e);
	}
	return { id, t0 };
}

export interface RequestOutcome {
	status: 'ok' | 'error' | 'cancelled';
	error?: string | null;
	meta?: CallMeta;
	httpStatus?: number | null;
}

export function finishRequest(handle: { id: string; t0: number }, o: RequestOutcome): void {
	const meta = o.meta ?? newCallMeta();
	const u = meta.usage;
	const now = Date.now();
	try {
		db()
			.prepare(
				`UPDATE llm_requests SET finished_at = ?, duration_ms = ?, status = ?, http_status = ?, error = ?,
				 retries = ?, retry_wait_ms = ?, input_tokens = ?, output_tokens = ?, cached_input_tokens = ?,
				 cache_write_tokens = ?, reasoning_tokens = ? WHERE id = ?`
			)
			.run(
				new Date(now).toISOString(),
				now - handle.t0,
				o.status,
				o.httpStatus !== undefined ? o.httpStatus : meta.httpStatus,
				o.error ?? null,
				meta.retries,
				Math.round(meta.retryWaitMs),
				u.inputTokens,
				u.outputTokens,
				u.cachedInputTokens,
				u.cacheWriteTokens,
				u.reasoningTokens,
				handle.id
			);
		publishRow(handle.id);
	} catch (e) {
		console.error('[requestLog] update failed', e);
	}
}

function messageOf(err: unknown): string {
	if (err instanceof Error) return err.message;
	return typeof err === 'string' ? err : JSON.stringify(err);
}

// ---------- raw payload capture (diagnostics) ----------

function diagnostics() {
	try {
		return repo.getSettings().diagnostics;
	} catch {
		return DEFAULT_DIAGNOSTICS;
	}
}

type CaptureMode = DiagnosticsSettings['capturePayloads'];

/** Per-request capture options. */
export interface CaptureOptions {
	/** Capture this request regardless of the saved mode (capture self-test). */
	forceCapture?: boolean;
	/** Called with the request-log id as soon as the row exists. */
	onStart?: (requestId: string) => void;
}

interface CaptureState {
	scope: CaptureScope | null;
	maxPayloadMB: number;
	modeAtStart: CaptureMode;
	forced: boolean;
}

/** A capture scope for a new request, or null when capture is off (and not forced). */
function captureScopeFor(opts: CaptureOptions = {}): CaptureState {
	const d = diagnostics();
	const forced = !!opts.forceCapture;
	return {
		scope: d.capturePayloads === 'off' && !forced ? null : newCaptureScope(),
		maxPayloadMB: d.maxPayloadMB,
		modeAtStart: d.capturePayloads,
		forced
	};
}

const pendingWrites = new Set<Promise<void>>();

function hostOf(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return '?';
	}
}

/** Why the 'failures' rule kept a request (human-readable). */
function failureReason(outcome: CaptureOutcome, exchanges: CaptureScope['exchanges']): string {
	if (outcome.status !== 'ok') return `request ended with status ${outcome.status}`;
	if (outcome.retries > 0)
		return `request needed ${outcome.retries} retr${outcome.retries === 1 ? 'y' : 'ies'}`;
	const odd = exchanges.find((e) => e.reason !== 'initial');
	if (odd) return `an attempt was a ${odd.reason}`;
	const bad = exchanges.find((e) => e.responseStatus !== null && e.responseStatus >= 400);
	if (bad) return `an attempt returned HTTP ${bad.responseStatus}`;
	if (exchanges.some((e) => e.error)) return 'an attempt recorded an error';
	return 'request succeeded';
}

type DecisionBase = Omit<
	CaptureDecision,
	'decision' | 'reason' | 'stored' | 'error' | 'settleMs' | 'at' | 'modeAtFinish'
>;

function decide(
	base: DecisionBase,
	modeAtFinish: CaptureMode,
	d: Pick<CaptureDecision, 'decision' | 'reason'> &
		Partial<Pick<CaptureDecision, 'stored' | 'error' | 'settleMs'>>
): void {
	const decision: CaptureDecision = {
		...base,
		at: new Date().toISOString(),
		modeAtFinish,
		decision: d.decision,
		reason: d.reason,
		stored: d.stored ?? 0,
		error: d.error ?? null,
		settleMs: d.settleMs ?? 0
	};
	recordCaptureDecision(decision);
	if (
		(decision.decision === 'no-exchanges' || decision.decision === 'error') &&
		(base.modeAtStart !== 'off' || base.forced)
	) {
		console.warn(
			`[capture] ${decision.decision}: purpose=${base.purpose} provider=${base.providerKind} model=${base.model || '-'} request=${base.requestId} — ${decision.reason}`
		);
	}
}

/**
 * After a request finished: wait for captured bodies to be read (streams may finish a moment later),
 * apply the capture mode, store, and re-publish the row with its payloadCount. Runs in the background;
 * never throws. The mode is read again here so a change made meanwhile applies. Every path records a
 * CaptureDecision (captureDiagnostics.ts).
 */
function finalizeCapture(
	requestId: string,
	ctx: Pick<RequestContext, 'purpose' | 'providerKind' | 'providerLabel' | 'model'>,
	cap: CaptureState,
	outcome: CaptureOutcome
): void {
	const scope = cap.scope;
	const summarize = (): DecisionBase => ({
		requestId,
		purpose: ctx.purpose,
		providerKind: ctx.providerKind,
		providerLabel: ctx.providerLabel,
		model: ctx.model,
		modeAtStart: cap.modeAtStart,
		...(cap.forced ? { forced: true } : {}),
		exchangesObserved: scope?.exchanges.length ?? 0,
		exchangesWithResponse: scope?.exchanges.filter((e) => e.responseStatus !== null).length ?? 0,
		exchanges: (scope?.exchanges ?? []).map((e) => ({
			host: hostOf(e.url),
			status: e.responseStatus,
			responseBytes: e.responseBytes,
			error: !!e.error
		}))
	});
	try {
		if (!scope) {
			decide(summarize(), diagnostics().capturePayloads, {
				decision: 'dropped-off',
				reason: 'capture was off when the request started'
			});
			return;
		}
		if (scope.exchanges.length === 0) {
			decide(summarize(), diagnostics().capturePayloads, {
				decision: 'no-exchanges',
				reason:
					outcome.status === 'ok'
						? "no HTTP exchanges were observed — the client's fetch wasn't instrumented or the call didn't go through fetch"
						: `no HTTP exchanges were observed — the request ended with status ${outcome.status} before reaching the network, or the client's fetch wasn't instrumented`
			});
			return;
		}
	} catch (e) {
		console.error('[requestLog] capture decision failed', e);
		return;
	}
	const p = (async () => {
		const t0 = Date.now();
		let modeAtFinish: CaptureMode = cap.modeAtStart;
		let settleMs = 0;
		try {
			await settleScope(scope);
			settleMs = Date.now() - t0;
			const d = diagnostics();
			modeAtFinish = d.capturePayloads;
			const mode: CaptureMode = cap.forced ? 'all' : d.capturePayloads;
			if (mode === 'off') {
				decide(summarize(), modeAtFinish, {
					decision: 'dropped-off',
					reason: 'capture was turned off before the request finished',
					settleMs
				});
				return;
			}
			if (!shouldKeep(mode, outcome, scope.exchanges)) {
				decide(summarize(), modeAtFinish, {
					decision: 'dropped-rule',
					reason: 'failures-only: request succeeded with no retries/repairs/errors',
					settleMs
				});
				return;
			}
			const stored = storePayloads(requestId, scope.exchanges, d.maxPayloadMB);
			publishRow(requestId);
			decide(summarize(), modeAtFinish, {
				decision: 'stored',
				reason: cap.forced
					? `stored ${stored} exchange(s) (capture forced on by the self-test)`
					: mode === 'all'
						? `stored ${stored} exchange(s) (mode all)`
						: `stored ${stored} exchange(s) (failures-only: ${failureReason(outcome, scope.exchanges)})`,
				stored,
				settleMs
			});
		} catch (e) {
			console.error('[requestLog] payload capture failed', e);
			const msg = messageOf(e);
			decide(summarize(), modeAtFinish, {
				decision: 'error',
				reason: `storing failed: ${msg}`,
				error: msg,
				settleMs: settleMs || Date.now() - t0
			});
		}
	})();
	pendingWrites.add(p);
	void p.finally(() => pendingWrites.delete(p));
}

/** Resolves once every pending payload write has finished (tests, shutdown). */
export async function flushPayloadWrites(): Promise<void> {
	while (pendingWrites.size) await Promise.all([...pendingWrites]);
}

/** Run one logical LLM request under a log row. `fn` gets the CallMeta to hand to the client. */
export async function trackRequest<T>(
	ctx: RequestContext,
	fn: (meta: CallMeta) => Promise<T>,
	signal?: AbortSignal,
	meta: CallMeta = newCallMeta(),
	opts: CaptureOptions = {}
): Promise<T> {
	const handle = startRequest(ctx);
	opts.onStart?.(handle.id);
	const cap = captureScopeFor(opts);
	try {
		const out = await runWithCapture(cap.scope, () => fn(meta));
		finishRequest(handle, { status: 'ok', meta });
		finalizeCapture(handle.id, ctx, cap, { status: 'ok', retries: meta.retries });
		return out;
	} catch (err) {
		const cancelled = signal?.aborted || isAbortError(err);
		const status = cancelled ? 'cancelled' : 'error';
		finishRequest(handle, {
			status,
			error: cancelled ? 'Cancelled' : messageOf(err),
			meta,
			httpStatus: cancelled ? meta.httpStatus : (errorStatus(err) ?? meta.httpStatus)
		});
		// Errors raised after a successful HTTP exchange (refusal, max_tokens, …) land on the last attempt.
		if (!cancelled && cap.scope)
			runWithCapture(cap.scope, () => noteAttemptError(messageOf(err), { onlyIfEmpty: true }));
		finalizeCapture(handle.id, ctx, cap, { status, retries: meta.retries });
		throw err;
	}
}

/** Wrap a client so every structured call / chat round is logged with `ctx`. */
export function withRequestLog(
	client: LlmClient,
	ctx: RequestContext,
	opts: CaptureOptions = {}
): LlmClient {
	return {
		structured: (req) =>
			trackRequest(ctx, (meta) => client.structured({ ...req, meta }), req.signal, req.meta, opts),
		chat: (req) =>
			trackRequest(ctx, (meta) => client.chat({ ...req, meta }), req.signal, req.meta, opts)
	};
}

/** Log a provider connectivity check (a model listing; no tokens). Never throws if `fn` doesn't. */
export async function trackProviderTest<R extends { ok: boolean; error?: string }>(
	ctx: { providerId: string | null; providerLabel: string; providerKind: ProviderKind },
	fn: () => Promise<R>,
	opts: CaptureOptions = {}
): Promise<R> {
	const full: RequestContext = { ...ctx, purpose: 'provider-test', model: '' };
	const handle = startRequest(full);
	opts.onStart?.(handle.id);
	const cap = captureScopeFor(opts);
	try {
		const r = await runWithCapture(cap.scope, fn);
		finishRequest(handle, {
			status: r.ok ? 'ok' : 'error',
			error: r.ok ? null : (r.error ?? null)
		});
		finalizeCapture(handle.id, full, cap, { status: r.ok ? 'ok' : 'error', retries: 0 });
		return r;
	} catch (err) {
		finishRequest(handle, { status: 'error', error: messageOf(err) });
		finalizeCapture(handle.id, full, cap, { status: 'error', retries: 0 });
		throw err;
	}
}

// ---------- queries ----------

export interface RequestFilters {
	purpose?: LlmPurpose;
	providerId?: string;
	judgeId?: string;
	rubricId?: string;
	documentId?: string;
	criterionId?: string;
	status?: LlmRequestLog['status'];
	/** true: only requests with stored payloads (payload_count > 0); false: only those without. */
	hasPayloads?: boolean;
	/** ISO timestamps: started_at >= since, < until. */
	since?: string;
	until?: string;
}

function where(f: RequestFilters): { sql: string; args: SQLInputValue[] } {
	const parts: string[] = [];
	const args: SQLInputValue[] = [];
	const eq = (col: string, v: string | undefined) => {
		if (v === undefined) return;
		parts.push(`l.${col} = ?`);
		args.push(v);
	};
	eq('purpose', f.purpose);
	eq('provider_id', f.providerId);
	eq('judge_id', f.judgeId);
	eq('rubric_id', f.rubricId);
	eq('document_id', f.documentId);
	eq('criterion_id', f.criterionId);
	eq('status', f.status);
	if (f.hasPayloads !== undefined)
		parts.push(f.hasPayloads ? 'l.payload_count > 0' : 'l.payload_count = 0');
	if (f.since) {
		parts.push('l.started_at >= ?');
		args.push(f.since);
	}
	if (f.until) {
		parts.push('l.started_at < ?');
		args.push(f.until);
	}
	return { sql: parts.length ? `WHERE ${parts.join(' AND ')}` : '', args };
}

interface Row {
	id: string;
	started_at: string;
	finished_at: string | null;
	duration_ms: number | null;
	purpose: LlmPurpose;
	provider_id: string | null;
	provider_label: string;
	provider_kind: ProviderKind;
	model: string;
	judge_id: string | null;
	judge_label: string | null;
	rubric_id: string | null;
	document_id: string | null;
	criterion_id: string | null;
	status: LlmRequestLog['status'];
	http_status: number | null;
	error: string | null;
	retries: number;
	retry_wait_ms: number;
	input_tokens: number | null;
	output_tokens: number | null;
	cached_input_tokens: number | null;
	cache_write_tokens: number | null;
	reasoning_tokens: number | null;
	payload_count: number | null;
	rubric_name: string | null;
	document_name: string | null;
	criterion_title: string | null;
}

const SELECT = `SELECT l.*, r.name AS rubric_name, d.filename AS document_name, c.title AS criterion_title
	FROM llm_requests l
	LEFT JOIN rubrics r ON r.id = l.rubric_id
	LEFT JOIN documents d ON d.id = l.document_id
	LEFT JOIN criteria c ON c.id = l.criterion_id`;

function toLog(r: Row): LlmRequestLog {
	const usage: TokenUsage = {
		inputTokens: r.input_tokens,
		outputTokens: r.output_tokens,
		cachedInputTokens: r.cached_input_tokens,
		cacheWriteTokens: r.cache_write_tokens,
		reasoningTokens: r.reasoning_tokens
	};
	return {
		id: r.id,
		startedAt: r.started_at,
		finishedAt: r.finished_at,
		durationMs: r.duration_ms,
		purpose: r.purpose,
		providerId: r.provider_id,
		providerLabel: r.provider_label,
		providerKind: r.provider_kind,
		model: r.model,
		judgeId: r.judge_id,
		judgeLabel: r.judge_label,
		rubricId: r.rubric_id,
		documentId: r.document_id,
		criterionId: r.criterion_id,
		status: r.status,
		httpStatus: r.http_status,
		error: r.error,
		retries: r.retries,
		retryWaitMs: r.retry_wait_ms,
		usage,
		payloadCount: Number(r.payload_count ?? 0),
		rubricName: r.rubric_name,
		documentName: r.document_name,
		criterionTitle: r.criterion_title
	};
}

export function getRequest(id: string): LlmRequestLog | undefined {
	const r = db().prepare(`${SELECT} WHERE l.id = ?`).get(id) as Row | undefined;
	return r ? toLog(r) : undefined;
}

/** Opaque cursor: `<startedAt>|<id>` (a bare ISO startedAt is accepted too). */
function cursorOf(r: LlmRequestLog): string {
	return `${r.startedAt}|${r.id}`;
}

/** Newest first. `before` is a cursor from a previous page. */
export function listRequests(f: RequestFilters & { limit?: number; before?: string } = {}): {
	requests: LlmRequestLog[];
	nextCursor: string | null;
} {
	const limit = Math.max(1, Math.min(f.limit ?? 100, 1000));
	const w = where(f);
	const parts = w.sql ? [w.sql] : [];
	const args = [...w.args];
	if (f.before) {
		const sep = f.before.indexOf('|');
		const kw = parts.length ? 'AND' : 'WHERE';
		if (sep >= 0) {
			const ts = f.before.slice(0, sep);
			parts.push(`${kw} (l.started_at < ? OR (l.started_at = ? AND l.id < ?))`);
			args.push(ts, ts, f.before.slice(sep + 1));
		} else {
			parts.push(`${kw} l.started_at < ?`);
			args.push(f.before);
		}
	}
	const rows = db()
		.prepare(`${SELECT} ${parts.join(' ')} ORDER BY l.started_at DESC, l.id DESC LIMIT ?`)
		.all(...args, limit + 1) as unknown as Row[];
	const requests = rows.slice(0, limit).map(toLog);
	return {
		requests,
		nextCursor: rows.length > limit ? cursorOf(requests[requests.length - 1]) : null
	};
}

const TOTALS = `COUNT(*) AS requests,
	COALESCE(SUM(l.status = 'error'), 0) AS errors,
	COALESCE(SUM(l.status = 'cancelled'), 0) AS cancelled,
	COALESCE(SUM(l.input_tokens), 0) AS inputTokens,
	COALESCE(SUM(l.output_tokens), 0) AS outputTokens,
	COALESCE(SUM(l.cached_input_tokens), 0) AS cachedInputTokens,
	COALESCE(SUM(l.cache_write_tokens), 0) AS cacheWriteTokens,
	COALESCE(SUM(l.reasoning_tokens), 0) AS reasoningTokens,
	COALESCE(SUM(l.duration_ms), 0) AS durationMs`;

const TOTAL_KEYS = [
	'requests',
	'errors',
	'cancelled',
	'inputTokens',
	'outputTokens',
	'cachedInputTokens',
	'cacheWriteTokens',
	'reasoningTokens',
	'durationMs'
] as const;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function totalsOf(r: Record<string, unknown>): UsageTotals {
	const out = {} as Record<(typeof TOTAL_KEYS)[number], number>;
	for (const k of TOTAL_KEYS) out[k] = Number(r[k] ?? 0);
	return out;
}

export interface UsageSummary {
	totals: UsageTotals;
	byProvider: ({ providerId: string | null; providerLabel: string; model: string } & UsageTotals)[];
	byJudge: ({ judgeId: string; judgeLabel: string } & UsageTotals)[];
	byPurpose: ({ purpose: LlmPurpose } & UsageTotals)[];
	byDay: ({ day: string } & UsageTotals)[];
}

/**
 * Aggregates over the filtered log. Labels are those of each group's most recent row (SQLite takes
 * bare columns from the MAX() row). `tzOffsetMinutes` shifts day boundaries (default UTC).
 */
export function summarizeRequests(f: RequestFilters = {}, tzOffsetMinutes = 0): UsageSummary {
	const d = db();
	const w = where(f);
	const all = (sql: string, extraArgs: SQLInputValue[] = []) =>
		d.prepare(sql).all(...extraArgs, ...w.args);
	const and = (cond: string) => (w.sql ? `${w.sql} AND ${cond}` : `WHERE ${cond}`);
	const totals = totalsOf(
		d.prepare(`SELECT ${TOTALS} FROM llm_requests l ${w.sql}`).get(...w.args) ?? {}
	);
	const byProvider = all(
		`SELECT l.provider_id AS providerId, l.provider_label AS providerLabel, l.model AS model,
		 MAX(l.started_at) AS last, ${TOTALS}
		 FROM llm_requests l ${w.sql} GROUP BY l.provider_id, l.model ORDER BY last DESC`
	).map((r) => ({
		providerId: (r.providerId as string | null) ?? null,
		providerLabel: str(r.providerLabel),
		model: str(r.model),
		...totalsOf(r)
	}));
	const byJudge = all(
		`SELECT l.judge_id AS judgeId, l.judge_label AS judgeLabel, MAX(l.started_at) AS last, ${TOTALS}
		 FROM llm_requests l ${and('l.judge_id IS NOT NULL')} GROUP BY l.judge_id ORDER BY last DESC`
	).map((r) => ({
		judgeId: String(r.judgeId),
		judgeLabel: str(r.judgeLabel),
		...totalsOf(r)
	}));
	const byPurpose = all(
		`SELECT l.purpose AS purpose, ${TOTALS} FROM llm_requests l ${w.sql}
		 GROUP BY l.purpose ORDER BY l.purpose`
	).map((r) => ({ purpose: r.purpose as LlmPurpose, ...totalsOf(r) }));
	const shift = `${Math.trunc(tzOffsetMinutes) >= 0 ? '+' : ''}${Math.trunc(tzOffsetMinutes)} minutes`;
	const byDay = all(
		`SELECT date(l.started_at, ?) AS day, ${TOTALS} FROM llm_requests l ${w.sql}
		 GROUP BY day ORDER BY day`,
		[shift]
	).map((r) => ({ day: String(r.day), ...totalsOf(r) }));
	return { totals, byProvider, byJudge, byPurpose, byDay };
}

/** Delete the whole log, including captured payloads. Returns the number of requests removed. */
export function clearRequests(): number {
	const d = db();
	d.prepare('DELETE FROM llm_payloads').run(); // also covered by ON DELETE CASCADE
	const n = Number(d.prepare('DELETE FROM llm_requests').run().changes);
	invalidatePayloadTotal();
	return n;
}

// ---------- HTTP query parsing (GET /api/activity, /api/activity/summary) ----------

const isoDate = z
	.string()
	.refine((s) => Number.isFinite(Date.parse(s)), 'must be an ISO date/time')
	.transform((s) => new Date(s).toISOString());

export const activityQuerySchema = z.object({
	limit: z.coerce.number().int().min(1).max(1000).optional(),
	before: z.string().min(1).max(200).optional(),
	purpose: z.enum(['grade', 'compile', 'chat', 'provider-test', 'screen', 'summary']).optional(),
	providerId: z.string().min(1).optional(),
	judgeId: z.string().min(1).optional(),
	rubricId: z.string().min(1).optional(),
	documentId: z.string().min(1).optional(),
	criterionId: z.string().min(1).optional(),
	status: z.enum(['running', 'ok', 'error', 'cancelled']).optional(),
	/** '1'/'true' → only requests with captured payloads; '0'/'false' → only those without. */
	hasPayloads: z
		.enum(['1', 'true', '0', 'false'])
		.transform((v) => v === '1' || v === 'true')
		.optional(),
	since: isoDate.optional(),
	until: isoDate.optional(),
	/** Summary only: minutes east of UTC for byDay boundaries (e.g. -300 for UTC-5). */
	tzOffset: z.coerce.number().int().min(-840).max(840).optional()
});
export type ActivityQuery = z.infer<typeof activityQuerySchema>;

/** Validate URL search params (empty values are ignored). Throws ZodError. */
export function parseActivityQuery(url: URL): ActivityQuery {
	const raw: Record<string, string> = {};
	for (const [k, v] of url.searchParams) if (v !== '') raw[k] = v;
	return activityQuerySchema.parse(raw);
}

// ---------- debug bundle (GET /api/activity/[id]/bundle) ----------

export interface RequestBundle {
	exportedAt: string;
	app: { name: string; version: string };
	request: LlmRequestLog;
	payloads: LlmPayload[];
	/** The provider as configured now (label/kind fall back to the request's snapshot); never keys. */
	provider: { id: string | null; kind: ProviderKind; label: string; baseUrl: string | null };
}

/** Everything needed to debug one request, without credentials. undefined if the request is unknown. */
export function requestBundle(id: string): RequestBundle | undefined {
	const request = getRequest(id);
	if (!request) return undefined;
	let p: ReturnType<typeof repo.getProvider>;
	try {
		p = request.providerId ? repo.getProvider(request.providerId) : undefined;
	} catch {
		p = undefined;
	}
	return {
		exportedAt: new Date().toISOString(),
		app: { name: pkg.name, version: pkg.version },
		request,
		payloads: listPayloads(id),
		provider: {
			id: request.providerId,
			kind: p?.kind ?? request.providerKind,
			label: p?.label ?? request.providerLabel,
			baseUrl: safeBaseUrl(p?.baseUrl)
		}
	};
}
