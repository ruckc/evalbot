<script lang="ts">
	// Integrity tab of an expanded submission: findings grouped by severity (then file and page), with
	// rescan and AI-screening actions. Excerpts are shown verbatim as monospace text (the server already
	// made invisible/control characters visible); nothing here is rendered as HTML or Markdown.
	import { Button, Callout, Icon, Spinner, Tag, Text, Tooltip } from '@ruckc/truss-ui';
	import { api, errorMessage } from '#lib/client/api';
	import { filesOf, plural } from '#lib/client/documents';
	import {
		SEVERITY,
		findingLabel,
		groupFindings,
		integrityTooltip,
		worstSeverity
	} from '#lib/client/integrity';
	import { viewer } from '#lib/client/viewer.svelte';
	import type { DocumentFinding, EvalDocument } from '#lib/types';

	let {
		doc: d,
		screenBlock = undefined,
		rescanning = false,
		screening = false,
		onrescan,
		onscreen
	}: {
		doc: EvalDocument;
		/** Why "Screen with AI" is unavailable (undefined when screening is configured). */
		screenBlock?: string;
		rescanning?: boolean;
		screening?: boolean;
		onrescan: () => void;
		onscreen: () => void;
	} = $props();

	const files = $derived(filesOf(d));
	const fileById = $derived(new Map(files.map((f) => [f.id, f])));

	let findings = $state<DocumentFinding[] | null>(null);
	let loadError = $state<string | null>(null);
	let loading = $state(false);

	// Reload whenever the scan or screening result changes.
	const version = $derived(
		`${d.id}|${d.integrity?.scannedAt ?? ''}|${d.integrity?.findings ?? ''}|${d.screening?.status}|${d.screening?.at ?? ''}|${d.contentHash}`
	);
	$effect(() => {
		void version;
		const id = d.id;
		if (!d.integrity) {
			findings = [];
			return;
		}
		let cancelled = false;
		loading = true;
		api
			.documentFindings(id)
			.then((f) => {
				if (cancelled) return;
				findings = f;
				loadError = null;
			})
			.catch((e: unknown) => {
				if (!cancelled) loadError = errorMessage(e);
			})
			.finally(() => {
				if (!cancelled) loading = false;
			});
		return () => {
			cancelled = true;
		};
	});

	const groups = $derived(
		groupFindings(
			findings ?? [],
			files.map((f) => f.id)
		)
	);
	const worst = $derived(worstSeverity(d.integrity));

	function where(f: DocumentFinding): string {
		const file = fileById.get(f.fileId);
		const name = file?.filename ?? 'Unknown file';
		if (f.page === null) return files.length > 1 ? name : 'Document-level';
		const p = `${file?.pageBasis === 'estimated' ? 'p. ~' : 'p. '}${f.page}`;
		return files.length > 1 ? `${name} · ${p}` : p;
	}

	function canOpen(f: DocumentFinding): boolean {
		const file = fileById.get(f.fileId);
		return !!file && file.status === 'ready' && f.page !== null;
	}

	function open(f: DocumentFinding) {
		if (!canOpen(f)) return;
		viewer.show({
			doc: d,
			fileId: f.fileId,
			page: f.page,
			bbox: f.bbox,
			// Without a location, highlight the text itself when the excerpt is plain (no escapes).
			quote: !f.bbox && f.excerpt && !f.excerpt.includes('⟨') ? f.excerpt.slice(0, 300) : null,
			bboxLabel: findingLabel(f.kind)
		});
	}

	const screenStatus = $derived.by(() => {
		const s = d.screening;
		switch (s?.status) {
			case 'queued':
				return { text: 'AI screening queued…', intent: 'primary' as const, busy: true };
			case 'running':
				return { text: 'AI screening in progress…', intent: 'primary' as const, busy: true };
			case 'done':
				return {
					text: `Screened with AI${s.at ? ` ${new Date(s.at).toLocaleString()}` : ''}`,
					intent: 'success' as const,
					busy: false
				};
			case 'error':
				return {
					text: `AI screening failed${s.error ? `: ${s.error}` : ''}`,
					intent: 'danger' as const,
					busy: false
				};
			default:
				return { text: 'Not screened with AI', intent: 'neutral' as const, busy: false };
		}
	});
</script>

<div class="integ">
	<div class="head">
		<div class="summary">
			{#if !d.integrity}
				<Text size="sm" tone="muted">
					{d.status === 'processing'
						? 'Scanned once processing finishes.'
						: 'This submission has not been scanned for hidden or AI-targeted content yet.'}
				</Text>
			{:else if d.integrity.findings === 0}
				<Tag size="sm" intent="success" icon="shield">No hidden or AI-targeted content found</Tag>
			{:else}
				<Tag
					size="sm"
					intent={worst ? SEVERITY[worst].intent : 'neutral'}
					icon="shield"
					title={integrityTooltip(d)}
				>
					{plural(d.integrity.findings, 'finding')}
				</Tag>
				{#if d.integrity.hiddenChars}
					<Text as="span" size="xs" tone="muted">
						{d.integrity.hiddenChars.toLocaleString('en')} characters of hidden text
					</Text>
				{/if}
			{/if}
			<span class="screen" data-intent={screenStatus.intent}>
				{#if screenStatus.busy}<Spinner size={10} />{:else}<Icon name="sparkles" size={12} />{/if}
				{screenStatus.text}
			</span>
		</div>
		<div class="acts">
			<Button
				size="sm"
				variant="outlined"
				icon="refresh"
				loading={rescanning}
				disabled={d.status === 'processing'}
				disabledReason="Wait until processing finishes"
				onclick={onrescan}
			>
				Rescan
			</Button>
			<Button
				size="sm"
				variant="tonal"
				intent="primary"
				icon="sparkles"
				loading={screening}
				disabled={!!screenBlock || d.status !== 'ready' || screenStatus.busy}
				disabledReason={screenBlock ??
					(d.status !== 'ready'
						? 'This submission is not ready yet'
						: 'Screening is already queued')}
				onclick={onscreen}
			>
				Screen with AI
			</Button>
		</div>
	</div>

	{#if loadError}
		<Callout intent="danger" title="Couldn't load the findings">{loadError}</Callout>
	{:else if loading && findings === null}
		<Spinner size={16} label="Loading findings" />
	{:else if groups.length}
		{#each groups as g (g.severity)}
			<section class="group" aria-label={SEVERITY[g.severity].plural}>
				<h4 class="ghead" data-sev={g.severity}>
					{SEVERITY[g.severity].plural} <span class="count">{g.findings.length}</span>
				</h4>
				<ul class="list">
					{#each g.findings as f (f.id)}
						{@const clickable = canOpen(f)}
						<li class="finding" data-sev={f.severity}>
							<div class="fhead">
								{#if clickable}
									<button
										type="button"
										class="kind link"
										title="Show this place in the document viewer"
										onclick={() => open(f)}
									>
										{findingLabel(f.kind)}
									</button>
								{:else}
									<span class="kind">{findingLabel(f.kind)}</span>
								{/if}
								<Tag size="sm" intent={SEVERITY[f.severity].intent}>
									{SEVERITY[f.severity].label}
								</Tag>
								{#if f.hidden}
									<Tooltip text="Not visible to a human reader">
										<Tag size="sm" variant="outlined" intent="danger" icon="eye-off" tabindex={0}>
											Hidden
										</Tag>
									</Tooltip>
								{/if}
								{#if clickable}
									<button type="button" class="where link" onclick={() => open(f)}>
										<Icon name="eye" size={12} />
										<bdi>{where(f)}</bdi>
									</button>
								{:else}
									<span class="where"><bdi>{where(f)}</bdi></span>
								{/if}
							</div>
							{#if f.detail}<Text as="p" size="xs" class="detail">{f.detail}</Text>{/if}
							{#if f.excerpt}
								<pre class="excerpt" dir="ltr">{f.excerpt}</pre>
							{/if}
						</li>
					{/each}
				</ul>
			</section>
		{/each}
	{/if}
</div>

<style>
	.integ {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		padding-block: var(--tr-space-1);
		min-width: 0;
	}
	.head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--tr-space-2);
	}
	.summary {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-1) var(--tr-space-2);
		min-width: 0;
	}
	.screen {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
		overflow-wrap: anywhere;
	}
	.screen[data-intent='success'] {
		color: var(--tr-success-text, var(--tr-success));
	}
	.screen[data-intent='danger'] {
		color: var(--tr-danger-text, var(--tr-danger));
	}
	.acts {
		display: flex;
		flex-wrap: wrap;
		gap: var(--tr-space-1);
	}
	.group {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-1);
	}
	.ghead {
		margin: 0;
		font-size: var(--tr-text-xs);
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--tr-on-surface-variant);
	}
	.ghead[data-sev='high'] {
		color: var(--tr-danger-text, var(--tr-danger));
	}
	.ghead[data-sev='warning'] {
		color: var(--tr-warning-text, var(--tr-warning));
	}
	.count {
		font-variant-numeric: tabular-nums;
		opacity: 0.8;
	}
	.list {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
	}
	.finding {
		display: flex;
		flex-direction: column;
		gap: 2px;
		padding: var(--tr-space-1) 0 var(--tr-space-1) var(--tr-space-2);
		border-left: 3px solid var(--tr-outline-variant);
		border-top: 1px solid var(--tr-outline-variant);
		min-width: 0;
	}
	.finding[data-sev='high'] {
		border-left-color: var(--tr-danger);
	}
	.finding[data-sev='warning'] {
		border-left-color: var(--tr-warning);
	}
	.fhead {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 2px var(--tr-space-1);
		min-width: 0;
	}
	.kind {
		font-weight: 600;
		font-size: var(--tr-text-sm);
	}
	.where {
		display: inline-flex;
		align-items: center;
		gap: 3px;
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
		overflow-wrap: anywhere;
		min-width: 0;
	}
	.link {
		all: unset;
		cursor: pointer;
		color: var(--tr-primary);
	}
	.kind.link {
		font-weight: 600;
		font-size: var(--tr-text-sm);
	}
	.where.link {
		display: inline-flex;
		align-items: center;
		gap: 3px;
		font-size: var(--tr-text-xs);
	}
	.link:hover {
		text-decoration: underline;
	}
	.link:focus-visible {
		box-shadow: var(--tr-focus-ring);
		border-radius: 2px;
	}
	.integ :global(.detail) {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.excerpt {
		margin: 2px 0 0;
		padding: var(--tr-space-1) var(--tr-space-2);
		max-height: 8rem;
		overflow: auto;
		background: var(--tr-surface-container);
		border-radius: var(--tr-radius-sm);
		font-family: var(--tr-font-mono, ui-monospace, monospace);
		font-size: var(--tr-text-xs);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		unicode-bidi: isolate;
	}
</style>
