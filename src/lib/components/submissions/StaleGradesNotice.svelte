<script lang="ts">
	// Shown after accepting (or reopening an accepted) finding changed the text judges read: the
	// submission's grades are stale. Offers "Grade stale cells" when the host wires it.
	import { Button, Callout } from '@ruckc/truss-ui';
	import type { FindingReviews } from '#lib/client/finding-review.svelte';

	let {
		reviews,
		onregrade = undefined,
		regradeBlock = undefined,
		regrading = false
	}: {
		reviews: FindingReviews;
		/** Grades this submission's missing and outdated cells. */
		onregrade?: () => void;
		/** Why grading this submission is unavailable. */
		regradeBlock?: string;
		regrading?: boolean;
	} = $props();
</script>

{#if reviews.staleNotice}
	<Callout intent="warning" title="Judge text updated: grades for this submission are now stale">
		<div class="stale">
			<span>
				Accepted findings are now part of the text judges read (reopening one takes it out again).
			</span>
			{#if onregrade}
				<Button
					size="sm"
					variant="tonal"
					intent="primary"
					icon="play"
					loading={regrading}
					disabled={!!regradeBlock}
					disabledReason={regradeBlock}
					onclick={onregrade}
				>
					Grade stale cells
				</Button>
			{/if}
			<Button size="sm" variant="minimal" onclick={() => (reviews.staleNotice = false)}>
				Close
			</Button>
		</div>
	</Callout>
{/if}

<style>
	.stale {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-1) var(--tr-space-2);
	}
</style>
