// Formatting and filter helpers for the Activity (LLM request log) page.

import type { Intent } from '@ruckc/truss-ui';
import type { ActivityFilters, ActivityRequest } from './api';
import type { LlmPurpose, LlmRequestLog } from '#lib/types';

const compactFmt = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const exactFmt = new Intl.NumberFormat('en');

/** 12.4K, 3.1M; values under 1000 as-is. */
export function compact(n: number | null | undefined): string {
	if (n === null || n === undefined) return '—';
	return Math.abs(n) < 1000 ? exactFmt.format(n) : compactFmt.format(n);
}

export function exact(n: number | null | undefined): string {
	return n === null || n === undefined ? '—' : exactFmt.format(n);
}

export function percent(part: number, whole: number): string {
	if (!whole) return '0%';
	const p = (part / whole) * 100;
	return `${p > 0 && p < 1 ? '<1' : p >= 10 || Number.isInteger(p) ? Math.round(p) : p.toFixed(1)}%`;
}

/** 850 ms · 4.2 s · 3 min 12 s · 1 h 4 min */
export function duration(ms: number | null | undefined): string {
	if (ms === null || ms === undefined) return '—';
	if (ms < 1000) return `${Math.round(ms)} ms`;
	const s = ms / 1000;
	if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} s`;
	const m = Math.floor(s / 60);
	if (m < 10) return `${m} min ${Math.round(s % 60)} s`;
	if (m < 60) return `${m} min`;
	return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function retriesText(r: Pick<LlmRequestLog, 'retries' | 'retryWaitMs'>): string {
	if (!r.retries) return '—';
	const n = `${r.retries} ${r.retries === 1 ? 'retry' : 'retries'}`;
	return r.retryWaitMs > 0 ? `${n} · waited ${duration(r.retryWaitMs)}` : n;
}

/** Request purposes, including 'screen' (LLM prompt-injection screening of a submission). */
export type Purpose = LlmPurpose;

export const PURPOSES: { value: Purpose; label: string; intent: Intent }[] = [
	{ value: 'grade', label: 'Grading', intent: 'primary' },
	{ value: 'compile', label: 'Compile', intent: 'accent' },
	{ value: 'chat', label: 'Assistant', intent: 'secondary' },
	{ value: 'screen', label: 'Screening', intent: 'warning' },
	{ value: 'summary', label: 'Report summary', intent: 'secondary' },
	{ value: 'provider-test', label: 'Provider test', intent: 'neutral' }
];

export function purposeLabel(p: Purpose): string {
	return PURPOSES.find((x) => x.value === p)?.label ?? p;
}
export function purposeIntent(p: Purpose): Intent {
	return PURPOSES.find((x) => x.value === p)?.intent ?? 'neutral';
}

export const STATUSES: { value: LlmRequestLog['status']; label: string; intent: Intent }[] = [
	{ value: 'running', label: 'Running', intent: 'primary' },
	{ value: 'ok', label: 'OK', intent: 'success' },
	{ value: 'error', label: 'Error', intent: 'danger' },
	{ value: 'cancelled', label: 'Cancelled', intent: 'neutral' }
];

export function statusLabel(s: LlmRequestLog['status']): string {
	return STATUSES.find((x) => x.value === s)?.label ?? s;
}
export function statusIntent(s: LlmRequestLog['status']): Intent {
	return STATUSES.find((x) => x.value === s)?.intent ?? 'neutral';
}

// ---------- time range ----------

export type RangeKey = '1h' | '24h' | '7d' | '30d' | 'all' | 'custom';

export const RANGES: { value: RangeKey; label: string; ariaLabel: string; ms?: number }[] = [
	{ value: '1h', label: '1h', ariaLabel: 'Last hour', ms: 3_600_000 },
	{ value: '24h', label: '24h', ariaLabel: 'Last 24 hours', ms: 86_400_000 },
	{ value: '7d', label: '7d', ariaLabel: 'Last 7 days', ms: 7 * 86_400_000 },
	{ value: '30d', label: '30d', ariaLabel: 'Last 30 days', ms: 30 * 86_400_000 },
	{ value: 'all', label: 'All', ariaLabel: 'All time' },
	{ value: 'custom', label: 'Custom', ariaLabel: 'Custom range' }
];

export const DEFAULT_RANGE: RangeKey = '7d';

/** The filter state as kept in the URL query string. */
export interface ActivityQuery {
	range: RangeKey;
	/** YYYY-MM-DD (custom range only). */
	from: string;
	to: string;
	purpose: string;
	provider: string;
	judge: string;
	rubric: string;
	status: string;
	/** '1' = only requests with captured raw exchanges. */
	payloads: string;
}

export function parseQuery(params: Pick<URLSearchParams, 'get'>): ActivityQuery {
	const range = params.get('range') as RangeKey | null;
	return {
		range: range && RANGES.some((r) => r.value === range) ? range : DEFAULT_RANGE,
		from: params.get('from') ?? '',
		to: params.get('to') ?? '',
		purpose: params.get('purpose') ?? '',
		provider: params.get('provider') ?? '',
		judge: params.get('judge') ?? '',
		rubric: params.get('rubric') ?? '',
		status: params.get('status') ?? '',
		payloads: params.get('payloads') === '1' ? '1' : ''
	};
}

export function queryString(q: ActivityQuery): string {
	const p = new URLSearchParams();
	if (q.range !== DEFAULT_RANGE) p.set('range', q.range);
	if (q.range === 'custom') {
		if (q.from) p.set('from', q.from);
		if (q.to) p.set('to', q.to);
	}
	for (const k of ['purpose', 'provider', 'judge', 'rubric', 'status', 'payloads'] as const) {
		if (q[k]) p.set(k, q[k]);
	}
	return p.toString();
}

function isoDay(d: Date): string {
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** `{ from, to }` (YYYY-MM-DD, local) covering the last `n` days including today. */
export function lastDays(n: number): { from: string; to: string } {
	const d = new Date();
	const to = isoDay(d);
	d.setDate(d.getDate() - (n - 1));
	return { from: isoDay(d), to };
}

function localMidnight(day: string, addDays = 0): string | undefined {
	const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(day);
	if (!m) return undefined;
	return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + addDays).toISOString();
}

/** API filters for a query; preset ranges are resolved against `now`. */
export function toFilters(q: ActivityQuery, now = Date.now()): ActivityFilters {
	const f: ActivityFilters = {
		purpose: q.purpose as ActivityFilters['purpose'],
		providerId: q.provider,
		judgeId: q.judge,
		rubricId: q.rubric,
		status: q.status as ActivityFilters['status'],
		hasPayloads: q.payloads === '1' || undefined
	};
	const preset = RANGES.find((r) => r.value === q.range);
	if (preset?.ms) f.since = new Date(now - preset.ms).toISOString();
	if (q.range === 'custom') {
		if (q.from) f.since = localMidnight(q.from);
		if (q.to) f.until = localMidnight(q.to, 1);
	}
	return f;
}

/** Whether a live request belongs in the current filtered view. */
export function matchesFilters(r: ActivityRequest, f: ActivityFilters): boolean {
	if (f.purpose && r.purpose !== f.purpose) return false;
	if (f.providerId && r.providerId !== f.providerId) return false;
	if (f.judgeId && r.judgeId !== f.judgeId) return false;
	if (f.rubricId && r.rubricId !== f.rubricId) return false;
	if (f.status && r.status !== f.status) return false;
	if (f.hasPayloads && !(r.payloadCount > 0)) return false;
	const t = Date.parse(r.startedAt);
	if (f.since && t < Date.parse(f.since)) return false;
	if (f.until && t >= Date.parse(f.until)) return false;
	return true;
}

export function hasNarrowingFilters(q: ActivityQuery): boolean {
	return !!(q.purpose || q.provider || q.judge || q.rubric || q.status || q.payloads);
}
