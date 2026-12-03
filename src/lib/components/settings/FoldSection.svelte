<script lang="ts">
	// A foldable block inside a Settings panel (<details>), its open state remembered by `fold`.
	// Keep the summary to one line of status so the important part is visible while folded;
	// interactive controls belong in the body (a button inside <summary> would toggle it).
	import { Icon } from '@ruckc/truss-ui';
	import type { Snippet } from 'svelte';
	import type { Fold } from '#lib/components/settings/fold.svelte';

	let {
		fold,
		summary,
		children,
		divided = false
	}: {
		fold: Fold;
		summary: Snippet;
		children: Snippet;
		/** A rule above the block, to separate it from the panel content before it. */
		divided?: boolean;
	} = $props();
</script>

<details class="fold" class:divided bind:open={fold.open}>
	<summary>
		<span class="chev"><Icon name="chevron-right" size={16} /></span>
		<span class="sum">{@render summary()}</span>
	</summary>
	<div class="body">{@render children()}</div>
</details>

<style>
	.fold.divided {
		margin-top: var(--tr-space-2);
		padding-top: var(--tr-space-3);
		border-top: 1px solid var(--tr-outline-variant);
	}
	summary {
		display: flex;
		align-items: center;
		gap: var(--tr-space-2);
		cursor: pointer;
		list-style: none;
		border-radius: var(--tr-radius-sm);
	}
	summary::-webkit-details-marker {
		display: none;
	}
	summary:focus-visible {
		outline: none;
		box-shadow: var(--tr-focus-ring, 0 0 0 2px var(--tr-primary));
	}
	.chev {
		display: inline-flex;
		flex: none;
		color: var(--tr-on-surface-variant);
		transition: transform var(--tr-dur-move, 150ms) var(--tr-ease, ease);
	}
	.fold[open] > summary .chev {
		transform: rotate(90deg);
	}
	.sum {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-2);
		min-width: 0;
	}
	.body {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		margin-top: var(--tr-space-2);
	}
</style>
