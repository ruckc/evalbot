// Capture self-test (Settings → Diagnostics): one tiny real call through the same client path as
// grading (clientFor + withRequestLog), with payload capture forced on for that request only, then a
// step-by-step report of what the capture layer saw. Never includes keys or bodies.
import { z } from 'zod';
import type { CaptureSelfTestReport, JudgeConfig } from '#lib/types';
import { DEFAULT_PERSONA } from '#lib/personas';
import * as repo from './repo';
import { clientFor, testProvider } from './llm';
import { captureFetchStats, scrub } from './llm/capture';
import { flushPayloadWrites, trackProviderTest, withRequestLog } from './requestLog';
import { captureDecisionFor } from './captureDiagnostics';
import { envKey } from './llm/env';

/** Client-cache id of the self-test client (its fingerprint covers provider/model/key/baseUrl). */
export const SELF_TEST_CLIENT_ID = 'capture-self-test';

const answerSchema = z.object({ ok: z.boolean() });

type Step = CaptureSelfTestReport['steps'][number];

function msg(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** Run the self-test against a saved provider. Returns null when the provider does not exist. */
export async function runCaptureSelfTest(
	providerId: string
): Promise<CaptureSelfTestReport | null> {
	const p = repo.getProvider(providerId);
	if (!p) return null;
	const secrets = [p.apiKey, envKey(p.kind)].filter((s): s is string => !!s);
	const clean = (s: string) => scrub(s, secrets);
	const steps: Step[] = [];
	const step = (name: string, ok: boolean, detail: string) =>
		steps.push({ name, ok, detail: clean(detail) });

	const mode = repo.getSettings().diagnostics.capturePayloads;
	step(
		'saved capture mode',
		true,
		`${mode} (forced on for this test only; the saved mode is not changed)`
	);

	let requestId: string | null = null;
	const onStart = (id: string) => (requestId = id);
	const before = captureFetchStats();
	const model = p.exposedModels[0];
	let callOk = false;
	let callDetail: string;

	if (model) {
		const judge: JudgeConfig = {
			id: SELF_TEST_CLIENT_ID,
			label: 'Capture self-test',
			providerId: p.id,
			model,
			enabled: true,
			temperature: 0,
			persona: DEFAULT_PERSONA,
			configHash: '',
			createdAt: '',
			provider: p.kind,
			baseUrl: p.baseUrl,
			apiKey: p.apiKey,
			structuredOutput: p.structuredOutput
		};
		let client;
		try {
			client = clientFor(judge);
			const structured = p.kind === 'openai-compatible' ? p.structuredOutput : 'native';
			step('client created', true, `${p.kind}, model ${model}, structured mode ${structured}`);
		} catch (err) {
			step('client created', false, msg(err));
			return { ok: false, requestId, steps };
		}
		try {
			const logged = withRequestLog(
				client,
				{
					purpose: 'provider-test',
					providerId: p.id,
					providerLabel: p.label,
					providerKind: p.kind,
					model
				},
				{ forceCapture: true, onStart }
			);
			const r = await logged.structured({
				system: 'You are a connectivity check. Answer with JSON only.',
				messages: [{ role: 'user', content: 'Reply with {"ok": true}.' }],
				schema: answerSchema,
				schemaName: 'CaptureSelfTest',
				maxTokens: 400
			});
			callOk = true;
			callDetail = `ok (${JSON.stringify(r)})`;
		} catch (err) {
			callDetail = msg(err);
		}
	} else {
		step(
			'client created',
			true,
			`${p.kind}: no exposed models — testing the model listing instead`
		);
		try {
			const r = await trackProviderTest(
				{ providerId: p.id, providerLabel: p.label, providerKind: p.kind },
				() => testProvider(p),
				{ forceCapture: true, onStart }
			);
			callOk = r.ok;
			callDetail = r.ok ? `ok (${r.models?.length ?? 0} models listed)` : (r.error ?? 'error');
		} catch (err) {
			callDetail = msg(err);
		}
	}

	await flushPayloadWrites();
	const after = captureFetchStats();
	const inScope = after.inScope - before.inScope;
	const outOfScope = after.outOfScope - before.outOfScope;
	const d = requestId ? captureDecisionFor(requestId) : null;

	const n = d?.exchangesObserved ?? 0;
	const hosts = [...new Set((d?.exchanges ?? []).map((e) => e.host))].join(', ') || '—';
	const statuses = (d?.exchanges ?? []).map((e) => e.status ?? 'no response').join(', ') || '—';
	step(
		'HTTP exchange observed by capture fetch',
		n > 0,
		n > 0
			? `${n} exchange(s); host ${hosts}; status ${statuses}`
			: `none. Capture fetch calls during the test: ${inScope} inside a capture scope, ${outOfScope} outside` +
					(outOfScope > 0
						? ' — the request context was lost before the HTTP call (calls outside a scope may also come from other activity)'
						: inScope === 0
							? " — the client's fetch was never called through the capture wrapper"
							: '')
	);
	const bytes = (d?.exchanges ?? []).reduce((s, e) => s + e.responseBytes, 0);
	const withResponse = d?.exchangesWithResponse ?? 0;
	step(
		'response body captured',
		bytes > 0,
		withResponse > 0
			? `${bytes} bytes over ${withResponse} response(s)`
			: n > 0
				? 'no HTTP response was received (transport error)'
				: 'nothing to capture'
	);
	step(
		'payloads stored',
		(d?.stored ?? 0) > 0,
		d
			? `${d.decision === 'stored' ? '' : `${d.decision}: `}${d.reason}${d.settleMs ? ` (bodies settled in ${d.settleMs} ms)` : ''}`
			: 'no capture decision was recorded for this request'
	);
	step('model call result', callOk, callDetail || 'no result');

	return { ok: (d?.stored ?? 0) > 0, requestId, steps };
}
