<script lang="ts">
	// One captured HTTP exchange: URL, error and Request / Response / Model output / Headers tabs.
	// With `fill`, it takes its parent's height and the body viewers scroll inside.
	import { DescriptionList, Table, Tabs, Tag, Text, Tooltip } from '@ruckc/truss-ui';
	import { isSse, modelOutput, tryJson } from '#lib/client/payloads';
	import BodyViewer from './BodyViewer.svelte';
	import type { LlmPayload } from '#lib/types';

	let {
		payload: s,
		requestId,
		tab = $bindable('response'),
		fill = false
	}: {
		payload: LlmPayload;
		requestId: string;
		tab?: string;
		fill?: boolean;
	} = $props();

	const output = $derived(modelOutput(s));
	const responseSse = $derived(isSse(s.responseBody, s.responseHeaders));

	const tabs = $derived([
		{ id: 'request', label: 'Request' },
		{ id: 'response', label: 'Response' },
		...(output ? [{ id: 'output', label: 'Model output' }] : []),
		{ id: 'headers', label: 'Headers' }
	]);
	$effect(() => {
		if (!tabs.some((t) => t.id === tab)) tab = 'response';
	});

	const statusText = $derived(
		s.responseStatus === null ? 'No response' : `HTTP ${s.responseStatus}`
	);
	const fname = (part: string) => `evalbot-${requestId.slice(0, 8)}-attempt${s.attempt}-${part}`;

	function headerRows(h: Record<string, string>) {
		return Object.entries(h).toSorted(([a], [b]) => a.localeCompare(b));
	}
</script>

{#snippet headersTable(h: Record<string, string>, caption: string)}
	{@const rows = headerRows(h)}
	{#if rows.length === 0}
		<Text tone="muted" size="sm">None recorded</Text>
	{:else}
		<Table dense aria-label={caption} columns={['Header', 'Value']}>
			{#each rows as [k, v] (k)}
				<tr>
					<td class="hk"><code>{k}</code></td>
					<td><code class="val">{v}</code></td>
				</tr>
			{/each}
		</Table>
	{/if}
{/snippet}

<div class="detail" class:fill>
	<div class="url">
		<Tag size="sm" variant="outlined">{s.method}</Tag>
		<code>{s.url}</code>
	</div>
	{#if s.error}
		<pre class="error">{s.error}</pre>
	{/if}
	<div class="tabs">
		<Tabs {tabs} bind:value={tab} label={`Attempt ${s.attempt}`} {fill}>
			{#snippet panel(id)}
				{#if id === 'request'}
					<div class="panel grow">
						<BodyViewer
							text={s.requestBody}
							label="Request body"
							filename={fname('request')}
							empty="No request body captured"
							{fill}
						/>
					</div>
				{:else if id === 'response'}
					<div class="panel grow">
						<BodyViewer
							text={s.responseBody}
							label="Response body"
							filename={fname('response')}
							stream={responseSse}
							empty={s.responseStatus === null ? 'No response was received' : 'Empty response body'}
							{fill}
						/>
					</div>
				{:else if id === 'output' && output}
					<div class="panel scroll">
						<Text size="xs" tone="muted">
							Extracted from the {responseSse ? 'streamed ' : ''}response: the assistant text and
							tool-call arguments EvalBot tries to parse as structured output.
						</Text>
						{#each output as part, i (i)}
							{@const parsed = tryJson(part.text)}
							{@const checkJson = part.kind === 'text' || part.kind === 'tool'}
							<div class="part">
								<div class="part-head">
									<strong class="part-label">{part.label}</strong>
									{#if checkJson && parsed.ok}
										<Tag size="sm" intent="success" variant="outlined">Valid JSON</Tag>
									{:else if checkJson && !parsed.ok && part.text.trim()}
										<Tooltip text={parsed.error}>
											<Tag size="sm" intent="warning" variant="outlined">Not valid JSON</Tag>
										</Tooltip>
									{/if}
								</div>
								{#if checkJson && !parsed.ok && part.text.trim()}
									<Text size="xs" tone="danger" wrap="anywhere">JSON.parse: {parsed.error}</Text>
								{/if}
								<BodyViewer
									text={part.text}
									label={part.label}
									filename={fname(`output-${i + 1}`)}
									empty="(empty)"
									maxHeight={fill ? '60vh' : '22rem'}
								/>
							</div>
						{/each}
					</div>
				{:else if id === 'headers'}
					<div class="panel scroll">
						<DescriptionList
							layout="grid"
							items={[
								{ term: 'Method', description: s.method },
								{ term: 'URL', description: s.url },
								{ term: 'Started', description: new Date(s.startedAt).toLocaleString() },
								{ term: 'Status', description: statusText }
							]}
						/>
						<h4>Request headers</h4>
						{@render headersTable(s.requestHeaders, 'Request headers')}
						<h4>Response headers</h4>
						{@render headersTable(s.responseHeaders, 'Response headers')}
						<Text size="xs" tone="muted">Credential headers are never stored.</Text>
					</div>
				{/if}
			{/snippet}
		</Tabs>
	</div>
</div>

<style>
	.detail {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		min-width: 0;
	}
	.detail.fill {
		height: 100%;
		min-height: 0;
	}
	.tabs {
		min-width: 0;
	}
	.fill .tabs {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
	}
	.panel {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
		padding-top: var(--tr-space-3);
		min-width: 0;
	}
	/* Tabs' own panel is a block box with a definite height: fill it. */
	.fill .panel {
		box-sizing: border-box;
		height: 100%;
		min-height: 0;
	}
	.fill .panel.scroll {
		overflow: auto;
		padding-inline-end: var(--tr-space-1);
	}
	.url {
		display: flex;
		align-items: baseline;
		gap: var(--tr-space-2);
		min-width: 0;
	}
	code {
		font-family: var(--tr-font-mono);
		font-size: var(--tr-text-xs);
		overflow-wrap: anywhere;
	}
	.hk {
		width: 35%;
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
		max-height: 8rem;
		overflow: auto;
		flex-shrink: 0;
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
