<script lang="ts">
	// "Send this text to the judges?" — asked before accepting hidden or high-severity findings (their
	// text then reaches the judges as ordinary text and the grades go stale). Excerpts are plain text.
	import { Button, Dialog, Tag, Text } from '@ruckc/truss-ui';
	import type { FindingReviews } from '#lib/client/finding-review.svelte';
	import { SEVERITY, findingLabel } from '#lib/client/integrity';
	import type { ReviewedFinding } from '#lib/types';

	let {
		reviews,
		where
	}: {
		reviews: FindingReviews;
		/** Where a finding is (file / page), shown with each one. */
		where: (f: ReviewedFinding) => string;
	} = $props();
</script>

<Dialog
	open={!!reviews.acceptAsk}
	title="Send this text to the judges?"
	size="md"
	onclose={() => reviews.answerAccept(false)}
>
	{#if reviews.acceptAsk}
		{@const n = reviews.acceptAsk.list.length}
		<div class="askbody">
			<Text size="sm">
				Accepting {n === 1 ? 'this finding' : `these ${n} findings`} sends {n === 1
					? 'its'
					: 'their'} text to the judges as ordinary text: no exclusion and no hidden-text markers. The
				submission's text changes, so its grades become stale and need re-running.
			</Text>
			<ul class="asklist">
				{#each reviews.acceptAsk.list.slice(0, 5) as f (f.id)}
					<li>
						<div class="askhead">
							<span class="kind">{findingLabel(f.kind)}</span>
							<Tag size="sm" intent={SEVERITY[f.severity].intent}>{SEVERITY[f.severity].label}</Tag>
							{#if f.hidden}
								<Tag size="sm" variant="outlined" intent="danger" icon="eye-off">Hidden</Tag>
							{/if}
							<span class="where"><bdi>{where(f)}</bdi></span>
						</div>
						{#if f.excerpt}<pre class="excerpt" dir="ltr">{f.excerpt}</pre>{/if}
					</li>
				{/each}
			</ul>
			{#if n > 5}
				<Text size="xs" tone="muted">…and {n - 5} more.</Text>
			{/if}
		</div>
	{/if}
	{#snippet footer()}
		<Button variant="minimal" onclick={() => reviews.answerAccept(false)}>Cancel</Button>
		<Button
			variant="filled"
			intent="warning"
			icon="send"
			onclick={() => reviews.answerAccept(true)}
		>
			Accept and send to judges
		</Button>
	{/snippet}
</Dialog>

<style>
	.askbody {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		min-width: 0;
	}
	.asklist {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		min-width: 0;
	}
	.askhead {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 2px var(--tr-space-1);
	}
	.kind {
		font-weight: 600;
		font-size: var(--tr-text-sm);
	}
	.where {
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
		overflow-wrap: anywhere;
		min-width: 0;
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
