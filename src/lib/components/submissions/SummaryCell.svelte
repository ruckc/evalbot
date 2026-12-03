<script lang="ts">
	// One matrix cell in Summary view: mean score, judge-spread strip and one status line. Its size is
	// fixed whatever the number of judges; hovering lists the judges, clicking opens the CellDrawer.
	import { Icon, Spinner, Tooltip } from '@ruckc/truss-ui';
	import { cellCounts, stripAriaLabel, type JudgeCell } from '#lib/client/cells';
	import { fmtScore } from '#lib/client/criteria';
	import { stanceLabel } from '#lib/client/personas';
	import type { CellAggregate, Criterion } from '#lib/types';
	import JudgeStrip from './JudgeStrip.svelte';

	let {
		cell,
		rows,
		criterion,
		name,
		suspect = false,
		onopen
	}: {
		/** A judge cited hidden text or a flagged passage (possible manipulation). */
		suspect?: boolean;
		cell: CellAggregate | undefined;
		rows: JudgeCell[];
		criterion: Criterion;
		/** "<submission>, <criterion>" for the accessible name. */
		name: string;
		onopen: () => void;
	} = $props();

	const counts = $derived(cellCounts(rows));
	const mean = $derived(cell?.meanScore ?? null);
	const stripLabel = $derived(stripAriaLabel(rows, mean));
	const sigma = $derived(
		cell?.disagreement && cell.stdDevNormalized !== null
			? cell.stdDevNormalized * (criterion.scaleMax - criterion.scaleMin)
			: null
	);

	function heat(n: number | null | undefined) {
		if (n === null || n === undefined) return undefined;
		return n >= 0.75 ? 'hi' : n >= 0.5 ? 'mid' : n >= 0.25 ? 'lo' : 'vlo';
	}

	const stateText: Record<JudgeCell['state'], string> = {
		done: '',
		outdated: 'outdated',
		pending: 'pending',
		error: 'failed',
		cancelled: 'cancelled',
		missing: 'ungraded'
	};
	const short = (s: string, n = 60) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
</script>

{#snippet judgesTip()}
	<span class="tip">
		<span class="tiphead">
			{criterion.title} · mean {fmtScore(mean)}{sigma !== null ? ` · σ ${sigma.toFixed(1)}` : ''}
		</span>
		{#if suspect}
			<span class="tsus">
				⚠ A judge cited hidden text or a flagged passage — possible manipulation
			</span>
		{/if}
		{#each rows as r (r.judgeId)}
			<span class="tiprow">
				<span class="tl">{r.judge?.label ?? 'Unknown judge'}</span>
				<span class="ts">{r.judge?.persona ? stanceLabel(r.judge.persona.stance) : ''}</span>
				<span class="tv">
					{r.grade && (r.state === 'done' || r.state === 'outdated')
						? fmtScore(r.grade.score)
						: '—'}
				</span>
				<span class="tst">{stateText[r.state]}</span>
			</span>
			{#if r.state === 'error' && r.note}<span class="terr">{short(r.note)}</span>{/if}
		{/each}
	</span>
{/snippet}

<Tooltip content={judgesTip} block placement="bottom" delay={450}>
	<button
		type="button"
		class="cell"
		data-heat={heat(cell?.meanNormalized)}
		data-testid="summary-cell"
		aria-label={`${name}: ${mean === null ? 'not graded' : `mean ${fmtScore(mean)}`}. ${stripLabel}${sigma !== null ? '. Judges disagree' : ''}${suspect ? '. A judge cited hidden or flagged text' : ''}`}
		onclick={onopen}
	>
		<span class="score">
			{fmtScore(mean)}{#if suspect}<span class="sus" aria-hidden="true">⚠</span>{/if}
		</span>
		<JudgeStrip
			{rows}
			scaleMin={criterion.scaleMin}
			scaleMax={criterion.scaleMax}
			{mean}
			label={stripLabel}
		/>
		<span class="status" aria-hidden="true">
			{#if counts.pending}<span class="st"><Spinner size={10} />{counts.pending}</span>{/if}
			{#if counts.error}<span class="st err">
					<Icon name="error" size={11} />{counts.error}
				</span>{/if}
			{#if counts.outdated}<span class="st warn">
					<Icon name="history" size={11} />{counts.outdated}
				</span>{/if}
			{#if counts.cancelled}<span class="st muted">
					<Icon name="ban" size={11} />{counts.cancelled}
				</span>{/if}
			{#if sigma !== null}<span class="st warn">
					<Icon name="warning" size={11} />σ{sigma.toFixed(1)}
				</span>{/if}
		</span>
	</button>
</Tooltip>

<style>
	.cell {
		all: unset;
		box-sizing: border-box;
		width: 100%;
		height: 3.5rem;
		padding: 2px var(--tr-space-1);
		display: grid;
		grid-template-rows: 1.15rem 16px 0.9rem;
		justify-items: center;
		align-content: center;
		row-gap: 2px;
		cursor: pointer;
		overflow: hidden;
	}
	.cell:hover {
		background: var(--tr-surface-container-high);
	}
	.cell:focus-visible {
		box-shadow: var(--tr-focus-ring-inset);
	}
	.cell[data-heat='hi'] {
		background: var(--tr-success-container);
		color: var(--tr-on-success-container);
	}
	.cell[data-heat='mid'] {
		background: var(--tr-surface-container);
	}
	.cell[data-heat='lo'] {
		background: var(--tr-warning-container);
		color: var(--tr-on-warning-container);
	}
	.cell[data-heat='vlo'] {
		background: var(--tr-danger-container);
		color: var(--tr-on-danger-container);
	}
	.score {
		font-weight: 600;
		font-size: var(--tr-text-md);
		line-height: 1.15rem;
		font-variant-numeric: tabular-nums;
	}
	.sus {
		margin-inline-start: 2px;
		font-size: 11px;
		color: var(--tr-danger-text, var(--tr-danger));
		vertical-align: top;
	}
	.tsus {
		color: var(--tr-danger-text, var(--tr-danger));
		font-weight: 600;
		margin-bottom: 2px;
	}
	.status {
		display: flex;
		align-items: center;
		gap: 6px;
		font-size: 11px;
		line-height: 0.9rem;
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
	.st {
		display: inline-flex;
		align-items: center;
		gap: 1px;
	}
	.st.err {
		color: var(--tr-danger-text, var(--tr-danger));
	}
	.st.warn {
		color: var(--tr-warning-text, var(--tr-warning));
	}
	.st.muted {
		opacity: 0.7;
	}
	.tip {
		display: flex;
		flex-direction: column;
		gap: 1px;
		width: 15rem;
		font-size: var(--tr-text-xs);
	}
	.tiphead {
		font-weight: 600;
		margin-bottom: 2px;
	}
	.tiprow {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto 1.6rem 3.6rem;
		gap: 6px;
		align-items: baseline;
	}
	.tl {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.ts {
		opacity: 0.7;
		white-space: nowrap;
	}
	.tv {
		text-align: end;
		font-variant-numeric: tabular-nums;
		font-weight: 600;
	}
	.tst {
		opacity: 0.75;
	}
	.terr {
		opacity: 0.8;
		padding-inline-start: 0.75rem;
		font-style: italic;
	}
</style>
