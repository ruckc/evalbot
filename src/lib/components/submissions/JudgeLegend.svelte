<script lang="ts">
	// One-line legend for the results matrix: what the strip marks and status icons mean, plus an
	// "N judges" summary whose hover card lists every judge.
	import { Button, HoverCard, Icon, Spinner, Tag } from '@ruckc/truss-ui';
	import { personaShortName, stanceIntent, stanceLabel } from '#lib/client/personas';
	import type { PublicJudgeConfig } from '#lib/types';

	let {
		judges,
		short,
		strip = true
	}: {
		judges: PublicJudgeConfig[];
		/** Short column labels (per-judge view), shown in the card when given. */
		short?: Map<string, string>;
		/** Explain the judge-spread strip (Summary view). */
		strip?: boolean;
	} = $props();
</script>

<div class="legend" aria-label="Legend" role="group">
	<HoverCard label="Enabled judges" placement="bottom">
		{#snippet trigger()}
			<Button size="sm" variant="minimal" icon="users" tooltip={false}>
				{judges.length} judge{judges.length === 1 ? '' : 's'}
			</Button>
		{/snippet}
		<div class="card">
			{#if judges.length === 0}
				<span class="muted">No enabled judges.</span>
			{/if}
			{#each judges as j (j.id)}
				<div class="jrow">
					{#if short}<span class="code">{short.get(j.id)}</span>{/if}
					<span class="jl">
						<strong>{j.label}</strong>
						<span class="muted">{j.providerLabel} · {j.model}</span>
					</span>
					{#if j.persona}
						<Tag
							size="sm"
							variant="outlined"
							intent={stanceIntent[j.persona.stance]}
							title={j.persona.role || undefined}
						>
							{personaShortName(j.persona)} · {stanceLabel(j.persona.stance)}
						</Tag>
					{/if}
				</div>
			{/each}
		</div>
	</HoverCard>
	{#if strip}
		<span class="item">
			<svg width="40" height="12" viewBox="0 0 40 12" aria-hidden="true">
				<line class="track" x1="2" x2="38" y1="6" y2="6" />
				<circle class="dot" cx="10" cy="6" r="3" />
				<circle class="dot" cx="26" cy="6" r="3" />
				<line class="mean" x1="18" x2="18" y1="0.5" y2="11.5" />
			</svg>
			judge scores, <span class="tick" aria-hidden="true"></span> mean
		</span>
		<span class="item">
			<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
				<circle class="dot" cx="5" cy="5" r="3.5" />
			</svg>
			graded
		</span>
		<span class="item">
			<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
				<circle class="dot outdated" cx="5" cy="5" r="3" />
			</svg>
			outdated
		</span>
	{:else}
		<span class="item"><Icon name="history" size={13} /> outdated</span>
	{/if}
	<span class="item"><Spinner size={11} /> pending</span>
	<span class="item err"><Icon name="error" size={13} /> failed</span>
	<span class="item"><Icon name="ban" size={13} /> cancelled</span>
	<span class="item warn"><Icon name="warning" size={13} /> judges disagree (σ)</span>
</div>

<style>
	.legend {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-1) var(--tr-space-4);
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
	}
	.item {
		display: inline-flex;
		align-items: center;
		gap: var(--tr-space-1);
		white-space: nowrap;
	}
	.err {
		color: var(--tr-danger-text, var(--tr-danger));
	}
	.warn {
		color: var(--tr-warning-text, var(--tr-warning));
	}
	.track {
		stroke: currentColor;
		stroke-opacity: 0.35;
	}
	.dot {
		fill: var(--tr-on-surface);
		fill-opacity: 0.8;
	}
	.dot.outdated {
		fill: var(--tr-surface);
		fill-opacity: 1;
		stroke: var(--tr-warning-text, var(--tr-warning));
		stroke-width: 1.5;
	}
	.mean {
		stroke: var(--tr-primary);
		stroke-width: 2;
		stroke-linecap: round;
	}
	.tick {
		display: inline-block;
		width: 2px;
		height: 11px;
		border-radius: 1px;
		background: var(--tr-primary);
	}
	.card {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		max-width: 30rem;
		font-size: var(--tr-text-sm);
	}
	.jrow {
		display: flex;
		align-items: center;
		gap: var(--tr-space-2);
	}
	.code {
		flex: none;
		min-width: 2.25rem;
		font-weight: 600;
		font-variant-numeric: tabular-nums;
		color: var(--tr-on-surface-variant);
	}
	.jl {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
	}
	.muted {
		color: var(--tr-on-surface-variant);
		font-size: var(--tr-text-xs);
	}
</style>
