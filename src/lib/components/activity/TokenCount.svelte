<script lang="ts">
	// A compact number (12.4K) with the exact value in a tooltip; null reads as "not reported".
	import { Tooltip } from '@ruckc/truss-ui';
	import { compact, exact } from '#lib/client/activity-format';

	let { value, unit = '' }: { value: number | null | undefined; unit?: string } = $props();
</script>

{#if value === null || value === undefined}
	<span class="muted" title="Not reported by the provider">—</span>
{:else if Math.abs(value) >= 1000}
	<Tooltip text={`${exact(value)}${unit ? ` ${unit}` : ''}`}>
		<span class="num">{compact(value)}</span>
	</Tooltip>
{:else}
	<span class="num">{exact(value)}</span>
{/if}

<style>
	.num {
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
	.muted {
		color: var(--tr-on-surface-variant);
	}
</style>
