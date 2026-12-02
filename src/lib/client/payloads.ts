// Helpers for the Activity drawer's raw HTTP exchange viewer (captured LLM request/response payloads).

import type { Intent } from '@ruckc/truss-ui';
import type { LlmPayload } from '#lib/types';

const sizeFmt = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });

/** 512 B · 12.4 KB · 3.1 MB (1024-based). */
export function bytes(n: number | null | undefined): string {
	if (n === null || n === undefined || !Number.isFinite(n)) return '—';
	if (n < 1024) return `${n} B`;
	const units = ['KB', 'MB', 'GB', 'TB'];
	let v = n / 1024;
	let i = 0;
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024;
		i++;
	}
	return `${sizeFmt.format(v)} ${units[i]}`;
}

export const REASONS: Record<
	LlmPayload['reason'],
	{ label: string; intent: Intent; hint: string }
> = {
	initial: { label: 'Initial', intent: 'neutral', hint: 'First attempt' },
	retry: { label: 'Retry', intent: 'warning', hint: 'Sent again after an error or rate limit' },
	repair: {
		label: 'Repair',
		intent: 'accent',
		hint: 'Sent again because the output did not match the expected structure'
	},
	fallback: {
		label: 'Fallback',
		intent: 'secondary',
		hint: 'Sent again with a different structured-output mode'
	}
};

export function reasonLabel(r: LlmPayload['reason']): string {
	return REASONS[r]?.label ?? r;
}
export function reasonIntent(r: LlmPayload['reason']): Intent {
	return REASONS[r]?.intent ?? 'neutral';
}

/** Whether an exchange failed (transport/parse error or a non-2xx status). */
export function exchangeFailed(p: LlmPayload): boolean {
	return !!p.error || p.responseStatus === null || p.responseStatus >= 400;
}

function header(h: Record<string, string>, name: string): string | undefined {
	const k = Object.keys(h).find((x) => x.toLowerCase() === name);
	return k ? h[k] : undefined;
}

/** A streamed (Server-Sent Events) body: by content type, else by shape. */
export function isSse(body: string | null, headers: Record<string, string> = {}): boolean {
	if (!body) return false;
	if (header(headers, 'content-type')?.includes('text/event-stream')) return true;
	return /^(data|event):/m.test(body.slice(0, 2000)) && !/^\s*[[{]/.test(body);
}

export type ParsedJson = { ok: true; value: unknown } | { ok: false; error: string };

export function tryJson(text: string | null): ParsedJson {
	if (text === null || !text.trim()) return { ok: false, error: 'Empty' };
	try {
		return { ok: true, value: JSON.parse(text) };
	} catch (e) {
		return { ok: false, error: e instanceof Error ? e.message : String(e) };
	}
}

/** Pretty-printed JSON, or null when the text is not JSON. */
export function prettyJson(text: string | null): string | null {
	const p = tryJson(text);
	return p.ok && p.value !== null && typeof p.value === 'object'
		? JSON.stringify(p.value, null, 2)
		: null;
}

// ---------- model output extraction ----------

/** One piece of what the model produced: text, tool-call arguments or reasoning. */
export interface OutputPart {
	label: string;
	text: string;
	kind: 'text' | 'tool' | 'reasoning' | 'refusal';
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
/** A stream event's block/choice index as a map key. */
const idx = (v: unknown): string =>
	typeof v === 'number' || typeof v === 'string' ? String(v) : '0';
/** Tool input given as an object (Anthropic, Gemini) is shown as JSON; strings as-is. */
const asText = (v: unknown): string =>
	typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v, null, 2);

function fromOpenAiChat(j: Obj): OutputPart[] | null {
	const choices = arr(j.choices);
	if (!choices.length) return null;
	const out: OutputPart[] = [];
	choices.forEach((c, i) => {
		if (!isObj(c)) return;
		const m = isObj(c.message) ? c.message : isObj(c.delta) ? c.delta : null;
		const suffix = choices.length > 1 ? ` (choice ${i})` : '';
		if (!m) {
			const t = str(c.text); // legacy completions
			if (t !== null) out.push({ label: `Text${suffix}`, text: t, kind: 'text' });
			return;
		}
		const reasoning = str(m.reasoning_content) ?? str(m.reasoning);
		if (reasoning) out.push({ label: `Reasoning${suffix}`, text: reasoning, kind: 'reasoning' });
		if (typeof m.content === 'string') {
			out.push({ label: `Content${suffix}`, text: m.content, kind: 'text' });
		} else if (Array.isArray(m.content)) {
			const t = m.content
				.map((p) => (isObj(p) ? (str(p.text) ?? '') : typeof p === 'string' ? p : ''))
				.join('');
			out.push({ label: `Content${suffix}`, text: t, kind: 'text' });
		}
		const refusal = str(m.refusal);
		if (refusal) out.push({ label: `Refusal${suffix}`, text: refusal, kind: 'refusal' });
		for (const tc of arr(m.tool_calls)) {
			if (!isObj(tc) || !isObj(tc.function)) continue;
			const name = str(tc.function.name) ?? 'tool';
			out.push({
				label: `Tool call: ${name}${suffix}`,
				text: asText(tc.function.arguments),
				kind: 'tool'
			});
		}
	});
	return out;
}

function fromOpenAiResponses(j: Obj): OutputPart[] | null {
	if (!Array.isArray(j.output)) return null;
	const out: OutputPart[] = [];
	for (const item of j.output) {
		if (!isObj(item)) continue;
		if (item.type === 'message') {
			for (const c of arr(item.content)) {
				if (!isObj(c)) continue;
				if (c.type === 'refusal')
					out.push({ label: 'Refusal', text: str(c.refusal) ?? '', kind: 'refusal' });
				else if (str(c.text) !== null)
					out.push({ label: 'Output text', text: str(c.text) ?? '', kind: 'text' });
			}
		} else if (item.type === 'function_call') {
			out.push({
				label: `Tool call: ${str(item.name) ?? 'function'}`,
				text: asText(item.arguments),
				kind: 'tool'
			});
		} else if (item.type === 'reasoning') {
			const t = arr(item.summary)
				.map((s) => (isObj(s) ? (str(s.text) ?? '') : ''))
				.join('\n');
			if (t) out.push({ label: 'Reasoning summary', text: t, kind: 'reasoning' });
		}
	}
	return out;
}

function fromAnthropic(j: Obj): OutputPart[] | null {
	if (!Array.isArray(j.content) || (j.type !== 'message' && j.role !== 'assistant')) return null;
	const out: OutputPart[] = [];
	for (const b of j.content) {
		if (!isObj(b)) continue;
		if (b.type === 'text') out.push({ label: 'Text', text: str(b.text) ?? '', kind: 'text' });
		else if (b.type === 'tool_use')
			out.push({
				label: `Tool use: ${str(b.name) ?? 'tool'}`,
				text: asText(b.input),
				kind: 'tool'
			});
		else if (b.type === 'thinking')
			out.push({ label: 'Thinking', text: str(b.thinking) ?? '', kind: 'reasoning' });
	}
	return out;
}

function fromGemini(j: Obj): OutputPart[] | null {
	const cands = arr(j.candidates);
	if (!cands.length) return null;
	const out: OutputPart[] = [];
	cands.forEach((c, i) => {
		if (!isObj(c) || !isObj(c.content)) return;
		const suffix = cands.length > 1 ? ` (candidate ${i})` : '';
		let text = '';
		let thought = '';
		for (const p of arr(c.content.parts)) {
			if (!isObj(p)) continue;
			if (typeof p.text === 'string') {
				if (p.thought === true) thought += p.text;
				else text += p.text;
			}
			if (isObj(p.functionCall)) {
				out.push({
					label: `Function call: ${str(p.functionCall.name) ?? 'function'}${suffix}`,
					text: asText(p.functionCall.args),
					kind: 'tool'
				});
			}
		}
		if (thought) out.unshift({ label: `Thoughts${suffix}`, text: thought, kind: 'reasoning' });
		if (text || !out.length) out.push({ label: `Text${suffix}`, text, kind: 'text' });
	});
	return out;
}

/** Assistant text / tool-call arguments from a non-streamed OpenAI, Anthropic or Gemini response body. */
export function extractFromJson(value: unknown): OutputPart[] | null {
	if (!isObj(value)) return null;
	for (const f of [fromOpenAiChat, fromOpenAiResponses, fromAnthropic, fromGemini]) {
		const parts = f(value);
		if (parts && parts.length) return parts;
	}
	return null;
}

/** The JSON `data:` payloads of an SSE body (skips `[DONE]` and non-JSON lines). */
function sseEvents(body: string): Obj[] {
	const events: Obj[] = [];
	for (const block of body.split(/\r?\n\r?\n/)) {
		const data = block
			.split(/\r?\n/)
			.filter((l) => l.startsWith('data:'))
			.map((l) => l.slice(5).replace(/^ /, ''))
			.join('\n');
		if (!data || data === '[DONE]') continue;
		try {
			const v = JSON.parse(data) as unknown;
			if (isObj(v)) events.push(v);
		} catch {
			/* not JSON */
		}
	}
	return events;
}

/** Concatenated delta text / tool arguments from a streamed OpenAI, Anthropic or Gemini body. */
export function extractFromSse(body: string): OutputPart[] | null {
	const events = sseEvents(body);
	if (!events.length) return null;
	let text = '';
	let reasoning = '';
	const tools = new Map<string, { name: string; args: string }>();
	const tool = (key: string, name?: string | null) => {
		let t = tools.get(key);
		if (!t) tools.set(key, (t = { name: name || 'tool', args: '' }));
		else if (name) t.name = name;
		return t;
	};
	let seen = false;
	for (const e of events) {
		// OpenAI chat completions chunks
		for (const c of arr(e.choices)) {
			if (!isObj(c) || !isObj(c.delta)) continue;
			seen = true;
			const d = c.delta;
			if (typeof d.content === 'string') text += d.content;
			const r = str(d.reasoning_content) ?? str(d.reasoning);
			if (r) reasoning += r;
			for (const tc of arr(d.tool_calls)) {
				if (!isObj(tc)) continue;
				const fn = isObj(tc.function) ? tc.function : {};
				const t = tool(`oa${idx(tc.index)}`, str(fn.name));
				t.args += str(fn.arguments) ?? '';
			}
		}
		// OpenAI Responses API events
		if (e.type === 'response.output_text.delta' && typeof e.delta === 'string') {
			seen = true;
			text += e.delta;
		}
		if (e.type === 'response.function_call_arguments.delta' && typeof e.delta === 'string') {
			seen = true;
			tool(`r${idx(e.output_index ?? e.item_id)}`).args += e.delta;
		}
		if (e.type === 'response.output_item.added' && isObj(e.item) && e.item.type === 'function_call')
			tool(`r${idx(e.output_index)}`, str(e.item.name));
		// Anthropic
		if (e.type === 'content_block_start' && isObj(e.content_block)) {
			seen = true;
			if (e.content_block.type === 'tool_use') tool(`a${idx(e.index)}`, str(e.content_block.name));
		}
		if (e.type === 'content_block_delta' && isObj(e.delta)) {
			seen = true;
			const d = e.delta;
			if (d.type === 'text_delta') text += str(d.text) ?? '';
			else if (d.type === 'thinking_delta') reasoning += str(d.thinking) ?? '';
			else if (d.type === 'input_json_delta')
				tool(`a${idx(e.index)}`).args += str(d.partial_json) ?? '';
		}
		// Gemini streamGenerateContent?alt=sse
		for (const c of arr(e.candidates)) {
			if (!isObj(c) || !isObj(c.content)) continue;
			seen = true;
			for (const p of arr(c.content.parts)) {
				if (!isObj(p)) continue;
				if (typeof p.text === 'string') {
					if (p.thought === true) reasoning += p.text;
					else text += p.text;
				}
				if (isObj(p.functionCall))
					tool(`g${tools.size}`, str(p.functionCall.name)).args += asText(p.functionCall.args);
			}
		}
	}
	if (!seen) return null;
	const out: OutputPart[] = [];
	if (reasoning) out.push({ label: 'Reasoning (streamed)', text: reasoning, kind: 'reasoning' });
	if (text || !tools.size) out.push({ label: 'Text (streamed)', text, kind: 'text' });
	for (const t of tools.values())
		out.push({ label: `Tool call: ${t.name} (streamed)`, text: t.args, kind: 'tool' });
	return out;
}

/** What the model produced in this exchange's response, or null if the body isn't a known shape. */
export function modelOutput(p: LlmPayload): OutputPart[] | null {
	const body = p.responseBody;
	if (!body) return null;
	if (isSse(body, p.responseHeaders)) return extractFromSse(body);
	const j = tryJson(body);
	return j.ok ? extractFromJson(j.value) : null;
}

/** Save text as a file (client-side). */
export function downloadText(text: string, filename: string, type = 'text/plain') {
	const url = URL.createObjectURL(new Blob([text], { type }));
	const a = document.createElement('a');
	a.href = url;
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}
