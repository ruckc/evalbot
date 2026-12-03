<script lang="ts">
	// What a piece of active content in a submission (PDF JavaScript/actions, Word remote templates,
	// DDE fields, OLE objects…) would do, from static analysis only: nothing was executed. Every string
	// here comes from the submitted file, so all of it is rendered as plain text (no {@html}, no links,
	// no highlighting); targets arrive defanged (hxxps://) and stay that way.
	import { CopyButton, Icon, Tag, Text } from '@ruckc/truss-ui';
	import { bytes } from '#lib/client/payloads';
	import type { ActiveContentDetail } from '#lib/types';

	let { detail: a }: { detail: ActiveContentDetail } = $props();

	const payload = $derived(
		a.payload &&
			(a.payload.name || a.payload.mimeType || a.payload.size !== null || a.payload.sha256)
			? a.payload
			: null
	);
</script>

<div class="ac">
	<div class="note">
		<Icon name="shield" size={12} />
		<span>Static analysis — not run. Nothing in this file was executed or opened.</span>
	</div>
	{#if a.summary}<p class="sum"><bdi>{a.summary}</bdi></p>{/if}
	<dl class="facts">
		<dt>Trigger</dt>
		<dd><bdi>{a.trigger || '—'}</bdi></dd>
		<dt>Mechanism</dt>
		<dd><bdi>{a.mechanism || '—'}</bdi></dd>
		{#if a.targets.length}
			<dt>{a.targets.length === 1 ? 'Target' : `Targets (${a.targets.length})`}</dt>
			<dd>
				<ul class="targets">
					{#each a.targets as t, i (i)}
						<li dir="ltr">{t}</li>
					{/each}
				</ul>
			</dd>
		{/if}
		{#if a.behaviours.length}
			<dt>Behaviour</dt>
			<dd class="chips">
				{#each a.behaviours as b, i (i)}
					<Tag size="sm" variant="outlined" intent="warning"><bdi>{b}</bdi></Tag>
				{/each}
			</dd>
		{/if}
		{#if payload}
			<dt>Payload</dt>
			<dd>
				<dl class="payload">
					{#if payload.name}
						<dt>Name</dt>
						<dd><bdi>{payload.name}</bdi></dd>
					{/if}
					{#if payload.mimeType}
						<dt>Type</dt>
						<dd><bdi>{payload.mimeType}</bdi></dd>
					{/if}
					{#if payload.size !== null}
						<dt>Size</dt>
						<dd title={`${payload.size.toLocaleString('en')} bytes`}>{bytes(payload.size)}</dd>
					{/if}
					{#if payload.sha256}
						<dt>SHA-256</dt>
						<dd class="hash">
							<code dir="ltr">{payload.sha256}</code>
							<CopyButton
								text={payload.sha256}
								label="Copy SHA-256"
								iconOnly
								size="sm"
								variant="minimal"
							/>
						</dd>
					{/if}
				</dl>
			</dd>
		{/if}
	</dl>
	{#if a.code}
		<details class="code">
			<summary>
				<Icon name="code" size={12} />
				Code ({a.code.length.toLocaleString('en')} characters{a.codeTruncated ? ', truncated' : ''})
			</summary>
			<pre dir="ltr">{a.code}</pre>
			{#if a.codeTruncated}
				<Text as="p" size="xs" tone="muted" class="trunc">
					Truncated — only the first part of the code is shown.
				</Text>
			{/if}
		</details>
	{/if}
</div>

<style>
	.ac {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-1);
		margin-top: 2px;
		padding: var(--tr-space-1) var(--tr-space-2);
		border: 1px solid var(--tr-outline-variant);
		border-radius: var(--tr-radius-sm);
		background: var(--tr-surface-container-low, var(--tr-surface-container));
		min-width: 0;
	}
	.note {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
	}
	.sum {
		margin: 0;
		font-size: var(--tr-text-sm);
		font-weight: 600;
		overflow-wrap: anywhere;
	}
	.facts,
	.payload {
		display: grid;
		grid-template-columns: max-content minmax(0, 1fr);
		gap: 2px var(--tr-space-2);
		margin: 0;
		font-size: var(--tr-text-xs);
	}
	dt {
		color: var(--tr-on-surface-variant);
		font-weight: 600;
	}
	dd {
		margin: 0;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.targets {
		margin: 0;
		padding: 0;
		list-style: none;
		display: flex;
		flex-direction: column;
		gap: 1px;
	}
	.targets li,
	.hash code,
	pre {
		font-family: var(--tr-font-mono, ui-monospace, monospace);
		font-size: var(--tr-text-xs);
		unicode-bidi: isolate;
		overflow-wrap: anywhere;
	}
	.chips {
		display: flex;
		flex-wrap: wrap;
		gap: 3px;
	}
	.hash {
		display: flex;
		align-items: center;
		gap: 2px;
	}
	.hash code {
		word-break: break-all;
	}
	.code summary {
		cursor: pointer;
		font-size: var(--tr-text-xs);
		color: var(--tr-primary);
	}
	.code summary:focus-visible {
		box-shadow: var(--tr-focus-ring);
		border-radius: 2px;
	}
	pre {
		margin: 4px 0 0;
		padding: var(--tr-space-1) var(--tr-space-2);
		max-height: 16rem;
		overflow: auto;
		background: var(--tr-surface-container);
		border-radius: var(--tr-radius-sm);
		white-space: pre-wrap;
	}
	.ac :global(.trunc) {
		margin: 2px 0 0;
	}
</style>
