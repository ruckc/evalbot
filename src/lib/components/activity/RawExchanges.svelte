<script lang="ts">
	// Captured HTTP exchanges (attempts) of one LLM request: attempt list + Request / Response /
	// Model output / Headers tabs for the selected attempt. Loaded when mounted (the drawer mounts it
	// when the section is opened).
	import {
		Button,
		Callout,
		DescriptionList,
		Spinner,
		Table,
		Tabs,
		Tag,
		Text,
		Tooltip
	} from '@ruckc/truss-ui';
	import { untrack } from 'svelte';
	import { api, errorMessage } from '#lib/client/api';
	import { duration } from '#lib/client/activity-format';
	import {
		REASONS,
		bytes,
		exchangeFailed,
		isSse,
		modelOutput,
		reasonIntent,
		reasonLabel,
		tryJson
	} from '#lib/client/payloads';
	import BodyViewer from './BodyViewer.svelte';
	import type { LlmPayload } from '#lib/types';

	let {
		requestId,
		payloadCount
	}: {
		requestId: string;
		/** Reloads when this grows (a running request captured another attempt). */
		payloadCount: number;
	} = $props();

	let payloads = $state<LlmPayload[]>([]);
	let loading = $state(true);
	let loadError = $state<string | null>(null);
	let selectedAttempt = $state<number | null>(null);
	let tab = $state('response');

	async function load() {
		loading = payloads.length === 0;
		loadError = null;
		const id = requestId;
		try {
			const list = await api.listPayloads(id);
			if (id !== requestId) return;
			payloads = list;
			// Default to the last failed attempt (what you are usually debugging), else the last one.
			if (selectedAttempt === null || !list.some((p) => p.attempt === selectedAttempt)) {
				const failed = list.findLast(exchangeFailed);
				selectedAttempt = (failed ?? list.at(-1))?.attempt ?? null;
				const sel = list.find((p) => p.attempt === selectedAttempt);
				tab = sel && modelOutput(sel) ? 'output' : 'response';
			}
		} catch (e) {
			loadError = errorMessage(e);
		} finally {
			loading = false;
		}
	}

	$effect(() => {
		void requestId;
		void payloadCount;
		untrack(() => void load());
	});

	const selected = $derived(payloads.find((p) => p.attempt === selectedAttempt) ?? null);
	const output = $derived(selected ? modelOutput(selected) : null);
	const responseSse = $derived(
		selected ? isSse(selected.responseBody, selected.responseHeaders) : false
	);

	const tabs = $derived([
		{ id: 'request', label: 'Request' },
		{ id: 'response', label: 'Response' },
		...(output ? [{ id: 'output', label: 'Model output' }] : []),
		{ id: 'headers', label: 'Headers' }
	]);
	$effect(() => {
		if (!tabs.some((t) => t.id === tab)) tab = 'response';
	});

	function select(p: LlmPayload) {
		selectedAttempt = p.attempt;
		if (tab === 'output' && !modelOutput(p)) tab = 'response';
	}

	function statusText(p: LlmPayload) {
		return p.responseStatus === null ? 'No response' : `HTTP ${p.responseStatus}`;
	}

	function headerRows(h: Record<string, string>) {
		return Object.entries(h).toSorted(([a], [b]) => a.localeCompare(b));
	}

	const fname = (p: LlmPayload, part: string) =>
		`evalbot-${requestId.slice(0, 8)}-attempt${p.attempt}-${part}`;
</script>

{#snippet headersTable(h: Record<string, string>, caption: string)}
	{@const rows = headerRows(h)}
	{#if rows.length === 0}
		<Text tone="muted" size="sm">None recorded</Text>
	{:else}
		<Table dense aria-label={caption} columns={[{ header: 'Header', width: '35%' }, 'Value']}>
			{#each rows as [k, v] (k)}
				<tr>
					<td><code>{k}</code></td>
					<td><code class="val">{v}</code></td>
				</tr>
			{/each}
		</Table>
	{/if}
{/snippet}

{#if loading}
	<div class="center"><Spinner size={20} label="Loading captured exchanges" /></div>
{:else if loadError}
	<Callout intent="danger" title="Could not load the captured exchanges">
		{loadError}
		<div class="retry">
			<Button size="sm" variant="outlined" icon="refresh" onclick={load}>Retry</Button>
		</div>
	</Callout>
{:else if payloads.length === 0}
	<Text tone="muted" size="sm">
		No exchanges are stored for this request any more (they may have been purged or pruned by the
		storage cap).
	</Text>
{:else}
	<div class="wrap">
		<ol class="attempts" aria-label="Attempts">
			{#each payloads as p (p.attempt)}
				{@const failed = exchangeFailed(p)}
				<li>
					<button
						type="button"
						class="attempt"
						class:active={p.attempt === selectedAttempt}
						class:failed
						aria-pressed={p.attempt === selectedAttempt}
						onclick={() => select(p)}
					>
						<span class="line">
							<span class="num">#{p.attempt}</span>
							<Tooltip text={REASONS[p.reason]?.hint ?? p.reason}>
								<Tag size="sm" intent={reasonIntent(p.reason)}>{reasonLabel(p.reason)}</Tag>
							</Tooltip>
							<Tag
								size="sm"
								variant="outlined"
								intent={p.responseStatus === null || p.responseStatus >= 400 ? 'danger' : 'success'}
							>
								{statusText(p)}
							</Tag>
							<span class="meta">{duration(p.durationMs)}</span>
							<span class="meta" title="Request size · response size">
								↑ {bytes(p.requestBytes)} · ↓ {bytes(p.responseBytes)}
							</span>
							{#if p.truncated}
								<Tooltip text="A body was longer than the capture limit and was cut">
									<Tag size="sm" intent="warning" variant="outlined">Truncated</Tag>
								</Tooltip>
							{/if}
						</span>
						{#if p.error}
							<span class="err">{p.error}</span>
						{/if}
					</button>
				</li>
			{/each}
		</ol>

		{#if selected}
			{@const s = selected}
			<div class="detail">
				<div class="url">
					<Tag size="sm" variant="outlined">{s.method}</Tag>
					<code>{s.url}</code>
				</div>
				{#if s.error}
					<pre class="error">{s.error}</pre>
				{/if}
				<Tabs {tabs} bind:value={tab} label={`Attempt ${s.attempt}`}>
					{#snippet panel(id)}
						<div class="panel">
							{#if id === 'request'}
								<BodyViewer
									text={s.requestBody}
									label="Request body"
									filename={fname(s, 'request')}
									empty="No request body captured"
								/>
							{:else if id === 'response'}
								<BodyViewer
									text={s.responseBody}
									label="Response body"
									filename={fname(s, 'response')}
									stream={responseSse}
									empty={s.responseStatus === null
										? 'No response was received'
										: 'Empty response body'}
								/>
							{:else if id === 'output' && output}
								<Text size="xs" tone="muted">
									Extracted from the {responseSse ? 'streamed ' : ''}response: the assistant text
									and tool-call arguments EvalBot tries to parse as structured output.
								</Text>
								{#each output as part, i (i)}
									{@const parsed = tryJson(part.text)}
									<div class="part">
										<div class="part-head">
											<strong class="part-label">{part.label}</strong>
											{#if part.kind === 'text' || part.kind === 'tool'}
												{#if parsed.ok}
													<Tag size="sm" intent="success" variant="outlined">Valid JSON</Tag>
												{:else if part.text.trim()}
													<Tooltip text={parsed.error}>
														<Tag size="sm" intent="warning" variant="outlined">Not valid JSON</Tag>
													</Tooltip>
												{/if}
											{/if}
										</div>
										{#if !parsed.ok && part.text.trim() && (part.kind === 'text' || part.kind === 'tool')}
											<Text size="xs" tone="danger" wrap="anywhere">
												JSON.parse: {parsed.error}
											</Text>
										{/if}
										<BodyViewer
											text={part.text}
											label={part.label}
											filename={fname(s, `output-${i + 1}`)}
											empty="(empty)"
											maxHeight="22rem"
										/>
									</div>
								{/each}
							{:else if id === 'headers'}
								<DescriptionList
									layout="grid"
									items={[
										{ term: 'Method', description: s.method },
										{ term: 'URL', description: s.url },
										{ term: 'Started', description: new Date(s.startedAt).toLocaleString() },
										{ term: 'Status', description: statusText(s) }
									]}
								/>
								<h4>Request headers</h4>
								{@render headersTable(s.requestHeaders, 'Request headers')}
								<h4>Response headers</h4>
								{@render headersTable(s.responseHeaders, 'Response headers')}
							{/if}
						</div>
					{/snippet}
				</Tabs>
			</div>
		{/if}
	</div>
{/if}

<style>
	.center {
		display: flex;
		justify-content: center;
		padding: var(--tr-space-4);
	}
	.retry {
		margin-top: var(--tr-space-2);
	}
	.wrap {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
		min-width: 0;
	}
	.attempts {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-1);
	}
	.attempt {
		all: unset;
		box-sizing: border-box;
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-1);
		width: 100%;
		padding: var(--tr-space-2) var(--tr-space-3);
		border: 1px solid var(--tr-outline-variant);
		border-inline-start: 3px solid var(--tr-success);
		border-radius: var(--tr-radius-md);
		cursor: pointer;
		background: var(--tr-surface-container-low);
	}
	.attempt.failed {
		border-inline-start-color: var(--tr-danger);
	}
	.attempt:hover {
		background: var(--tr-surface-container);
	}
	.attempt.active {
		background: var(--tr-primary-container);
		border-color: var(--tr-primary);
	}
	.attempt:focus-visible {
		outline: 2px solid var(--tr-primary);
		outline-offset: 2px;
	}
	.line {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-2);
	}
	.num {
		font-weight: 600;
		font-variant-numeric: tabular-nums;
	}
	.meta {
		font-size: var(--tr-text-sm);
		color: var(--tr-on-surface-variant);
		font-variant-numeric: tabular-nums;
	}
	.err {
		font-size: var(--tr-text-sm);
		color: var(--tr-danger-text);
		overflow-wrap: anywhere;
		display: -webkit-box;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 3;
		line-clamp: 3;
		overflow: hidden;
	}
	.detail {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		min-width: 0;
	}
	.url {
		display: flex;
		align-items: baseline;
		gap: var(--tr-space-2);
		min-width: 0;
	}
	.url code,
	code {
		font-family: var(--tr-font-mono);
		font-size: var(--tr-text-xs);
		overflow-wrap: anywhere;
	}
	.val {
		color: var(--tr-on-surface-variant);
	}
	.error {
		margin: 0;
		padding: var(--tr-space-2) var(--tr-space-3);
		border-radius: var(--tr-radius-md);
		background: var(--tr-danger-container);
		color: var(--tr-on-surface);
		font-family: var(--tr-font-mono);
		font-size: var(--tr-text-xs);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		max-height: 12rem;
		overflow: auto;
	}
	.panel {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
		padding-top: var(--tr-space-3);
		min-width: 0;
	}
	.part {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
	}
	.part-head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-2);
	}
	.part-label {
		font-size: var(--tr-text-sm);
		font-weight: 600;
	}
	h4 {
		margin: var(--tr-space-2) 0 0;
		font-size: var(--tr-text-sm);
		font-weight: 600;
	}
</style>
