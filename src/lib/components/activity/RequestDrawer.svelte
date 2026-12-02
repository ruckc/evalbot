<script lang="ts">
	// Every field of one logged LLM request.
	import {
		Accordion,
		Button,
		CopyButton,
		DescriptionDetail,
		DescriptionList,
		DescriptionTerm,
		Drawer,
		RelativeTime,
		Spinner,
		Tag,
		Text
	} from '@ruckc/truss-ui';
	import { resolve } from '$app/paths';
	import {
		duration,
		exact,
		percent,
		purposeIntent,
		purposeLabel,
		retriesText,
		statusIntent,
		statusLabel
	} from '#lib/client/activity-format';
	import { api, type ActivityRequest } from '#lib/client/api';
	import RawExchanges from './RawExchanges.svelte';

	let {
		open = $bindable(false),
		request,
		rubricName
	}: {
		open?: boolean;
		request: ActivityRequest | null;
		/** Fallback rubric name when the row has none. */
		rubricName: (id: string) => string | undefined;
	} = $props();

	const KIND_LABEL: Record<string, string> = {
		anthropic: 'Anthropic',
		openai: 'OpenAI',
		gemini: 'Google Gemini',
		'openai-compatible': 'OpenAI-compatible'
	};

	/** Open sections of the "Raw exchanges" accordion; reset when another request is shown. */
	let rawOpen = $state<string[]>([]);
	let shownId: string | null = null;
	$effect.pre(() => {
		const id = request?.id ?? null;
		if (id !== shownId) {
			shownId = id;
			rawOpen = [];
		}
	});

	function attempts(n: number) {
		return `${n} attempt${n === 1 ? '' : 's'}`;
	}

	function abs(iso: string | null) {
		if (!iso) return '—';
		const d = new Date(iso);
		return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
	}
</script>

<Drawer
	bind:open
	title="Request details"
	position="right"
	size="md"
	width={request && request.payloadCount > 0 ? 'min(56rem, 100vw)' : undefined}
	bottomBelow={640}
>
	{#if request}
		{@const r = request}
		{@const u = r.usage}
		<div class="body">
			{#if r.error}
				<section aria-label="Error">
					<h3 class="err-h">Error</h3>
					<pre class="error">{r.error}</pre>
				</section>
			{/if}

			<div class="tags">
				<Tag intent={purposeIntent(r.purpose)}>{purposeLabel(r.purpose)}</Tag>
				{#if r.status === 'running'}
					<Tag intent="primary">
						{#snippet iconSnippet()}<Spinner size={12} />{/snippet}
						Running
					</Tag>
				{:else}
					<Tag intent={statusIntent(r.status)}>{statusLabel(r.status)}</Tag>
				{/if}
				{#if r.httpStatus !== null}
					<Tag variant="outlined">HTTP {r.httpStatus}</Tag>
				{/if}
				{#if r.payloadCount > 0}
					<Tag variant="outlined" intent="primary" icon="code">
						Raw exchanges · {attempts(r.payloadCount)}
					</Tag>
				{/if}
			</div>

			{#if r.payloadCount > 0}
				<section class="raw">
					<div class="raw-head">
						<h3>Raw HTTP exchanges</h3>
						<Button
							size="sm"
							variant="outlined"
							icon="download"
							href={api.bundleUrl(r.id)}
							download
						>
							Download debug bundle
						</Button>
					</div>
					<Accordion
						items={[{ id: 'raw', title: `Requests and responses (${attempts(r.payloadCount)})` }]}
						bind:open={rawOpen}
					>
						{#snippet body()}
							{#if rawOpen.includes('raw')}
								<RawExchanges requestId={r.id} payloadCount={r.payloadCount} />
							{/if}
						{/snippet}
					</Accordion>
					<Text tone="muted" size="sm">
						Credential headers are never stored. Bodies include the submission text sent to the
						model; they stay in EvalBot's local database. The debug bundle is one JSON file with
						this request and every captured exchange.
					</Text>
				</section>
			{:else if r.status !== 'running'}
				<Text tone="muted" size="sm">
					The raw request and response were not captured.
					<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved path + fragment -->
					<a href={`${resolve('/settings')}#diagnostics`}>Settings → Diagnostics</a> controls which requests
					are captured.
				</Text>
			{/if}

			<section>
				<h3>Model</h3>
				<DescriptionList
					layout="grid"
					items={[
						{ term: 'Provider', description: r.providerLabel || '—' },
						{ term: 'Provider type', description: KIND_LABEL[r.providerKind] ?? r.providerKind },
						{ term: 'Model', description: r.model || '—' },
						{ term: 'Judge', description: r.judgeLabel ?? 'None (assistant or provider call)' }
					]}
				/>
			</section>

			{#if r.rubricId || r.documentId || r.criterionId}
				<section>
					<h3>Context</h3>
					<DescriptionList layout="grid">
						{#if r.rubricId}
							<DescriptionTerm>Rubric</DescriptionTerm>
							<DescriptionDetail>
								<a href={resolve('/rubrics/[id]/results', { id: r.rubricId })}>
									{r.rubricName ?? rubricName(r.rubricId) ?? 'Rubric'}
								</a>
							</DescriptionDetail>
						{/if}
						{#if r.documentId}
							<DescriptionTerm>Submission</DescriptionTerm>
							<DescriptionDetail>
								{r.documentName ?? 'Submission'} <code>{r.documentId}</code>
							</DescriptionDetail>
						{/if}
						{#if r.criterionId}
							<DescriptionTerm>Criterion</DescriptionTerm>
							<DescriptionDetail>
								{r.criterionTitle ?? 'Criterion'} <code>{r.criterionId}</code>
							</DescriptionDetail>
						{/if}
					</DescriptionList>
				</section>
			{/if}

			<section>
				<h3>Timing</h3>
				<DescriptionList layout="grid">
					<DescriptionTerm>Started</DescriptionTerm>
					<DescriptionDetail>
						{abs(r.startedAt)} (<RelativeTime value={r.startedAt} live />)
					</DescriptionDetail>
					<DescriptionTerm>Finished</DescriptionTerm>
					<DescriptionDetail>
						{r.finishedAt ? abs(r.finishedAt) : 'Still running'}
					</DescriptionDetail>
					<DescriptionTerm>Duration</DescriptionTerm>
					<DescriptionDetail>{duration(r.durationMs)}</DescriptionDetail>
					<DescriptionTerm>Retries</DescriptionTerm>
					<DescriptionDetail>{r.retries ? retriesText(r) : 'None'}</DescriptionDetail>
				</DescriptionList>
			</section>

			<section>
				<h3>Token usage</h3>
				<DescriptionList layout="grid">
					<DescriptionTerm>Input</DescriptionTerm>
					<DescriptionDetail>
						{u.inputTokens === null ? 'not reported' : exact(u.inputTokens)}
					</DescriptionDetail>
					<DescriptionTerm>Cached input</DescriptionTerm>
					<DescriptionDetail>
						{#if u.cachedInputTokens === null}
							not reported
						{:else}
							{exact(u.cachedInputTokens)}
							{#if u.inputTokens}
								<Text tone="muted" size="sm">
									({percent(u.cachedInputTokens, u.inputTokens)} of input)
								</Text>
							{/if}
						{/if}
					</DescriptionDetail>
					<DescriptionTerm>Cache writes</DescriptionTerm>
					<DescriptionDetail>
						{u.cacheWriteTokens === null ? 'not reported' : exact(u.cacheWriteTokens)}
					</DescriptionDetail>
					<DescriptionTerm>Output</DescriptionTerm>
					<DescriptionDetail>
						{u.outputTokens === null ? 'not reported' : exact(u.outputTokens)}
					</DescriptionDetail>
					<DescriptionTerm>Reasoning</DescriptionTerm>
					<DescriptionDetail>
						{u.reasoningTokens === null ? 'not reported' : exact(u.reasoningTokens)}
					</DescriptionDetail>
				</DescriptionList>
				<Text tone="muted" size="sm">
					Input includes cached tokens; output includes reasoning tokens.
				</Text>
			</section>

			<section>
				<h3>Identifiers</h3>
				<div class="id">
					<code>{r.id}</code>
					<CopyButton text={r.id} label="Copy request id" iconOnly size="sm" variant="minimal" />
				</div>
			</section>
		</div>
	{/if}
</Drawer>

<style>
	.body {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-5);
	}
	.tags {
		display: flex;
		flex-wrap: wrap;
		gap: var(--tr-space-2);
	}
	section {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
	}
	h3 {
		margin: 0;
		font-size: var(--tr-text-sm);
		font-weight: 600;
		color: var(--tr-on-surface-variant);
		text-transform: uppercase;
		letter-spacing: 0.04em;
	}
	.err-h {
		color: var(--tr-danger-text);
	}
	.raw-head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--tr-space-2);
	}
	.error {
		margin: 0;
		padding: var(--tr-space-3);
		border-radius: var(--tr-radius-md);
		background: var(--tr-danger-container);
		color: var(--tr-on-surface);
		font-family: var(--tr-font-mono);
		font-size: var(--tr-text-sm);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		max-height: 20rem;
		overflow: auto;
	}
	code {
		font-family: var(--tr-font-mono);
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
		overflow-wrap: anywhere;
	}
	.id {
		display: flex;
		align-items: center;
		gap: var(--tr-space-2);
	}
	a {
		color: var(--tr-primary-text);
	}
</style>
