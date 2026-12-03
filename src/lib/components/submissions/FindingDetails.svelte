<script lang="ts">
	// The body of one integrity finding: its review (state, when, note), the inline note editor, the
	// detector's explanation, the excerpt and active-content details. Everything from the submitted file
	// is plain text (no {@html}); excerpts are bidi-isolated monospace with invisible characters already
	// made visible by the server.
	import { Button, Input, RelativeTime, Text } from '@ruckc/truss-ui';
	import {
		ACCEPT_HELP,
		DISMISS_HELP,
		type FindingReviews,
		type ReviewHooks
	} from '#lib/client/finding-review.svelte';
	import { REVIEW_LABEL, findingLabel, reviewState } from '#lib/client/integrity';
	import type { ReviewedFinding } from '#lib/types';
	import ActiveContentPanel from './ActiveContentPanel.svelte';

	let {
		reviews,
		finding: f,
		hooks = {},
		excerptLines = 6
	}: {
		reviews: FindingReviews;
		finding: ReviewedFinding;
		/** Passed to the review made by saving the note. */
		hooks?: ReviewHooks;
		/** Excerpt height before it scrolls. */
		excerptLines?: number;
	} = $props();

	const rs = $derived(reviewState(f));
	const muted = $derived(rs !== 'open');
	const editing = $derived(!!reviews.noteFor && reviews.noteFor.fp === f.fingerprint);
</script>

{#if f.review}
	<div class="rev" class:muted>
		<span>
			{REVIEW_LABEL[rs]}
			<RelativeTime value={f.review.reviewedAt} />
		</span>
		{#if f.review.note}
			<span class="rnote">— <bdi>{f.review.note}</bdi></span>
		{/if}
	</div>
{/if}
{#if editing && reviews.noteFor}
	{@const status = reviews.noteFor.status}
	<form
		class="noteform"
		{@attach (el: HTMLFormElement) => el.querySelector('input')?.focus()}
		onsubmit={(e) => {
			e.preventDefault();
			void reviews.saveNote(f, hooks);
		}}
	>
		<Input
			size="sm"
			bind:value={reviews.noteText}
			placeholder="Note (optional)"
			aria-label={`Note for ${status === 'accepted' ? 'accepting' : 'dismissing'} ${findingLabel(f.kind)}`}
			maxlength={500}
			onkeydown={(e: KeyboardEvent) => {
				if (e.key === 'Escape') {
					e.preventDefault();
					e.stopPropagation();
					reviews.cancelNote();
				}
			}}
		/>
		<Button size="sm" variant="tonal" intent="primary" type="submit">
			{f.review?.status === status ? 'Save note' : status === 'accepted' ? 'Accept' : 'Dismiss'}
		</Button>
		<Button size="sm" variant="minimal" onclick={() => reviews.cancelNote()}>Cancel</Button>
		<Text as="span" size="xs" tone="muted" class="notehelp">
			{status === 'accepted' ? ACCEPT_HELP : DISMISS_HELP}
		</Text>
	</form>
{/if}
{#if f.detail}<Text as="p" size="xs" class={muted ? 'fd-detail muted' : 'fd-detail'}>
		{f.detail}
	</Text>{/if}
{#if f.excerpt}
	<pre
		class="excerpt"
		class:muted
		dir="ltr"
		style:max-height="{excerptLines * 1.45 + 1}em">{f.excerpt}</pre>
{/if}
{#if f.activeContent}
	<div class:muted><ActiveContentPanel detail={f.activeContent} /></div>
{/if}

<style>
	.muted,
	:global(.fd-detail.muted) {
		opacity: 0.7;
	}
	:global(.fd-detail) {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.rev {
		display: flex;
		flex-wrap: wrap;
		gap: 0 4px;
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
		min-width: 0;
	}
	.rnote {
		font-style: italic;
		overflow-wrap: anywhere;
		min-width: 0;
	}
	.noteform {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-1);
		max-width: 36rem;
	}
	.noteform :global(.tr-field) {
		flex: 1 1 14rem;
		min-width: 0;
	}
	.noteform :global(.notehelp) {
		flex-basis: 100%;
	}
	.excerpt {
		margin: 2px 0 0;
		padding: var(--tr-space-1) var(--tr-space-2);
		overflow: auto;
		background: var(--tr-surface-container);
		border-radius: var(--tr-radius-sm);
		font-family: var(--tr-font-mono, ui-monospace, monospace);
		font-size: var(--tr-text-xs);
		line-height: 1.45;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		unicode-bidi: isolate;
	}
</style>
