<script lang="ts">
	// A submission's integrity at a glance: a shield coloured by the worst finding (high red, warning
	// amber, info muted; hidden when clean) with counts in the tooltip. Counts are of open findings;
	// when every finding was reviewed, a quiet "✓ n" hint remains. Unscanned → "not scanned".
	import { Icon, Spinner, Tooltip } from '@ruckc/truss-ui';
	import { integrityTooltip, reviewedCount, worstSeverity } from '#lib/client/integrity';
	import type { EvalDocument } from '#lib/types';

	let {
		doc,
		onopen
	}: {
		doc: EvalDocument;
		/** Opens the submission's Integrity tab. */
		onopen?: () => void;
	} = $props();

	const worst = $derived(worstSeverity(doc.integrity));
	const tip = $derived(integrityTooltip(doc));
	const screening = $derived(
		doc.screening?.status === 'queued' || doc.screening?.status === 'running'
	);
	// Counts cover open findings only (accepted/dismissed ones no longer need attention).
	const flagged = $derived((doc.integrity?.high ?? 0) + (doc.integrity?.warning ?? 0));
	const reviewed = $derived(reviewedCount(doc.integrity));
</script>

{#if !doc.integrity}
	{#if doc.status === 'ready'}
		<Tooltip text={tip}>
			<span class="unscanned" tabindex="-1">not scanned</span>
		</Tooltip>
	{/if}
{:else if worst || screening}
	<Tooltip text={tip}>
		<button
			type="button"
			class="badge"
			data-sev={worst ?? 'none'}
			aria-label={`Integrity: ${tip}`}
			onclick={onopen}
		>
			{#if screening}<Spinner size={10} />{:else}<Icon name="shield" size={12} />{/if}
			{#if worst === 'high' || worst === 'warning'}<span class="n">{flagged}</span>{/if}
		</button>
	</Tooltip>
{:else if reviewed}
	<!-- Everything reviewed: a quiet hint, no colour. -->
	<Tooltip text={tip}>
		<button
			type="button"
			class="badge"
			data-sev="reviewed"
			aria-label={`Integrity: ${tip}`}
			onclick={onopen}
		>
			<Icon name="tick" size={12} />
			<span class="n">{reviewed}</span>
		</button>
	</Tooltip>
{/if}

<style>
	.badge {
		all: unset;
		box-sizing: border-box;
		display: inline-flex;
		align-items: center;
		gap: 2px;
		height: 18px;
		padding: 0 4px;
		border-radius: 9px;
		font-size: var(--tr-text-xs);
		font-weight: 600;
		font-variant-numeric: tabular-nums;
		cursor: pointer;
		border: 1px solid transparent;
	}
	.badge:focus-visible {
		box-shadow: var(--tr-focus-ring);
	}
	.badge[data-sev='high'] {
		background: var(--tr-danger-container);
		color: var(--tr-on-danger-container);
		border-color: var(--tr-danger);
	}
	.badge[data-sev='warning'] {
		background: var(--tr-warning-container);
		color: var(--tr-on-warning-container);
		border-color: var(--tr-warning);
	}
	.badge[data-sev='info'],
	.badge[data-sev='none'] {
		color: var(--tr-on-surface-variant);
		border-color: var(--tr-outline-variant);
	}
	.badge[data-sev='reviewed'] {
		color: var(--tr-on-surface-variant);
		opacity: 0.7;
		font-weight: 400;
	}
	.unscanned {
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
		opacity: 0.75;
		font-style: italic;
	}
</style>
