// Model listing + connectivity checks per provider.
import type { ModelInfo, ProviderConfig, ProviderKind } from '#lib/types';
import { anthropicSdk } from './anthropic';
import { ENV_KEYS, envKey } from './env';
import { geminiSdk } from './gemini';
import { openaiSdk } from './openai';
import { errorStatus } from './retry';
import type { Connection } from './types';

/** The parts of a provider needed to reach it (works for unsaved drafts too). */
export type ProviderDraft = Pick<ProviderConfig, 'kind' | 'baseUrl' | 'apiKey'>;

const LIST_TIMEOUT_MS = 20_000;

const KIND_NAMES: Record<ProviderKind, string> = {
	anthropic: 'Anthropic',
	openai: 'OpenAI',
	gemini: 'Gemini',
	'openai-compatible': 'OpenAI-compatible server'
};

function conn(p: ProviderDraft): Connection {
	return { provider: p.kind, baseUrl: p.baseUrl || null, apiKey: p.apiKey || null };
}

/** Turns SDK / network errors into a message a user can act on. */
export function readableError(err: unknown, p: ProviderDraft): string {
	const where = p.baseUrl || KIND_NAMES[p.kind];
	const status = errorStatus(err);
	const raw = err instanceof Error ? err.message : String(err);
	if (status === 401 || status === 403) {
		return `Authentication failed (${status}) for ${where}: check the API key. ${raw}`.trim();
	}
	if (status === 404) {
		return `Not found (404) at ${where}: check the base URL${p.kind === 'openai-compatible' ? ' (usually ends with /v1)' : ''}.`;
	}
	if (status !== undefined) return `${KIND_NAMES[p.kind]} returned HTTP ${status}: ${raw}`;
	const chain: string[] = [];
	const seen = new Set<unknown>();
	const walk = (e: unknown, depth: number): void => {
		if (!e || typeof e !== 'object' || depth > 5 || seen.has(e)) return;
		seen.add(e);
		const x = e as { name?: string; code?: unknown; cause?: unknown; errors?: unknown };
		if (typeof x.code === 'string') chain.push(x.code);
		if (x.name === 'TimeoutError' || x.name === 'APIConnectionTimeoutError') chain.push('timeout');
		walk(x.cause, depth + 1);
		// AggregateError (e.g. localhost resolving to both ::1 and 127.0.0.1)
		if (Array.isArray(x.errors)) for (const sub of x.errors) walk(sub, depth + 1);
	};
	walk(err, 0);
	const codes = chain.join(' ');
	if (/ECONNREFUSED/.test(codes)) return `Connection refused at ${where}: is the server running?`;
	if (/ENOTFOUND|EAI_AGAIN/.test(codes)) return `Cannot resolve host for ${where}.`;
	if (/timeout|ETIMEDOUT/i.test(codes) || /timed? ?out/i.test(raw))
		return `Timed out reaching ${where}.`;
	if (/connection error|fetch failed/i.test(raw)) return `Cannot reach ${where}: ${raw}`;
	return raw || 'Unknown error';
}

function requireKey(p: ProviderDraft): void {
	if (p.kind === 'openai-compatible') return;
	if (!p.apiKey && !envKey(p.kind)) {
		throw new Error(`No API key: enter one or set ${ENV_KEYS[p.kind].join(' / ')}.`);
	}
}

// ---------------------------------------------------------------- OpenAI filtering

/** Substrings marking OpenAI models that cannot serve chat/text generation. */
const OPENAI_EXCLUDE = [
	'embedding',
	'embed',
	'tts',
	'whisper',
	'transcribe',
	'dall-e',
	'image',
	'moderation',
	'realtime',
	'audio',
	'search',
	'sora',
	'babbage',
	'davinci',
	'computer-use',
	'deep-research'
];
const OPENAI_CHAT_PREFIX = /^(ft:)?(gpt-|o\d|chatgpt-|codex)/;

/** True when an OpenAI model id is usable for chat / structured text generation. */
export function isOpenAiChatModel(id: string): boolean {
	const s = id.toLowerCase();
	if (!OPENAI_CHAT_PREFIX.test(s)) return false;
	return !OPENAI_EXCLUDE.some((x) => s.includes(x));
}

/** Filter + sort an OpenAI model listing: chat-capable only, newest first, then by id. */
export function filterOpenAiModels(models: { id: string; created?: number }[]): ModelInfo[] {
	return models
		.filter((m) => isOpenAiChatModel(m.id))
		.sort((a, b) => (b.created ?? 0) - (a.created ?? 0) || a.id.localeCompare(b.id))
		.map((m) => ({ id: m.id, displayName: null, contextWindow: null }));
}

/** Generic OpenAI-compatible servers: hide obvious non-chat models only. */
const COMPAT_EXCLUDE = /embed|rerank|whisper|tts|bge-|clip/i;

// ---------------------------------------------------------------- per provider

async function anthropicList(p: ProviderDraft): Promise<ModelInfo[]> {
	const sdk = anthropicSdk(conn(p));
	const out: ModelInfo[] = [];
	for await (const m of sdk.models.list({ limit: 100 }, { timeout: LIST_TIMEOUT_MS })) {
		if (m.lifecycle === 'retired') continue;
		out.push({
			id: m.id,
			displayName: m.display_name || null,
			contextWindow: m.max_input_tokens ?? null
		});
	}
	return out; // API order: newest first
}

async function openaiList(p: ProviderDraft): Promise<ModelInfo[]> {
	const sdk = openaiSdk(conn(p));
	const raw: { id: string; created?: number }[] = [];
	for await (const m of sdk.models.list({ timeout: LIST_TIMEOUT_MS })) raw.push(m);
	return filterOpenAiModels(raw);
}

async function geminiList(p: ProviderDraft): Promise<ModelInfo[]> {
	const ai = geminiSdk(conn(p));
	const out: ModelInfo[] = [];
	const pager = await ai.models.list({
		config: { pageSize: 100, abortSignal: AbortSignal.timeout(LIST_TIMEOUT_MS) }
	});
	for await (const m of pager) {
		if (!m.name) continue;
		if (m.supportedActions && !m.supportedActions.includes('generateContent')) continue;
		const id = m.name.replace(/^models\//, '');
		if (/embedding|aqa|imagen|veo/i.test(id)) continue;
		out.push({ id, displayName: m.displayName || null, contextWindow: m.inputTokenLimit ?? null });
	}
	return out;
}

interface OllamaTag {
	name: string;
	details?: { parameter_size?: string; quantization_level?: string; context_length?: number };
	capabilities?: string[];
}

/** If the base URL points at Ollama, /api/tags gives sizes, quantization, context and capabilities. */
async function ollamaTags(baseUrl: string): Promise<Map<string, OllamaTag> | null> {
	try {
		const u = new URL(baseUrl);
		const res = await fetch(new URL('/api/tags', u.origin), {
			signal: AbortSignal.timeout(5_000)
		});
		if (!res.ok) return null;
		const body = (await res.json()) as { models?: OllamaTag[] };
		if (!Array.isArray(body.models)) return null;
		return new Map(body.models.map((m) => [m.name, m]));
	} catch {
		return null;
	}
}

async function compatibleList(p: ProviderDraft): Promise<ModelInfo[]> {
	if (!p.baseUrl) throw new Error('A base URL is required for OpenAI-compatible providers.');
	const sdk = openaiSdk(conn(p));
	const [raw, tags] = await Promise.all([
		(async () => {
			const ids: string[] = [];
			for await (const m of sdk.models.list({ timeout: LIST_TIMEOUT_MS })) ids.push(m.id);
			return ids;
		})(),
		ollamaTags(p.baseUrl)
	]);
	const out: ModelInfo[] = [];
	for (const id of raw) {
		const t = tags?.get(id);
		if (t?.capabilities && !t.capabilities.includes('completion')) continue;
		if (!t && COMPAT_EXCLUDE.test(id)) continue;
		const extra = [t?.details?.parameter_size, t?.details?.quantization_level].filter(Boolean);
		out.push({
			id,
			displayName: extra.length ? `${id} (${extra.join(', ')})` : null,
			contextWindow: t?.details?.context_length ?? null
		});
	}
	return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** Lists the models a provider offers. Throws an Error with a readable message on failure. */
export async function listProviderModels(p: ProviderDraft): Promise<ModelInfo[]> {
	try {
		requireKey(p);
		switch (p.kind) {
			case 'anthropic':
				return await anthropicList(p);
			case 'openai':
				return await openaiList(p);
			case 'gemini':
				return await geminiList(p);
			case 'openai-compatible':
				return await compatibleList(p);
			default:
				throw new Error(`Unknown provider kind: ${JSON.stringify(p.kind)}`);
		}
	} catch (err) {
		throw new Error(readableError(err, p), { cause: err });
	}
}

/** Connectivity check = a live model listing. Never throws. */
export async function testProvider(
	p: ProviderDraft
): Promise<{ ok: boolean; latencyMs: number; models?: ModelInfo[]; error?: string }> {
	const t0 = Date.now();
	try {
		const models = await listProviderModels(p);
		return { ok: true, latencyMs: Date.now() - t0, models };
	} catch (err) {
		return {
			ok: false,
			latencyMs: Date.now() - t0,
			error: err instanceof Error ? err.message : String(err)
		};
	}
}
