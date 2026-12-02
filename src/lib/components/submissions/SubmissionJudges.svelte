<script lang="ts">
	// Judges tab of an expanded submission: one row per judge, one column per leaf criterion with that
	// judge's score and status, the judge's weighted total, and a Mean footer row. Scores far from the
	// cell mean are highlighted. Clicking a score opens the CellDrawer at that judge.
	import { Icon, Spinner, Table, Tag, Tooltip } from '@ruckc/truss-ui';
	import {
		cellJudges,
		judgeTotal,
		outlierThreshold,
		type JudgeCell,
		type JudgeCellState
	} from '#lib/client/cells';
	import { fmtScore } from '#lib/client/criteria';
	import { personaShortName, stanceIntent, stanceLabel } from '#lib/client/personas';
	import type { CellAggregate, Criterion, EvalDocument, PublicJudgeConfig } from '#lib/types';

	let {
		doc,
		cols,
		cell,
		judges,
		weights,
		total,
		disagreementThreshold,
		onopen
	}: {
		doc: EvalDocument;
		cols: { criterion: Criterion; path: string[] }[];
		cell: (docId: string, critId: string) => CellAggregate | undefined;
		/** Enabled judges, in display order. */
		judges: PublicJudgeConfig[];
		weights: Map<string, number>;
		total: { total: number | null; complete: boolean } | undefined;
		disagreementThreshold: number;
		onopen: (criterionId: string, judgeId?: string) => void;
	} = $props();

	/** Per criterion: the judges' cells (enabled judges first, then others with grades). */
	const grid = $derived(
		cols.map((c) => {
			const agg = cell(doc.id, c.criterion.id);
			return { c, agg, rows: cellJudges(agg, judges, c.criterion, doc) };
		})
	);
	const leafIds = $derived(cols.map((c) => c.criterion.id));
	const limit = $derived(outlierThreshold(disagreementThreshold));
	const hasGrades = $derived(grid.some((g) => (g.agg?.grades.length ?? 0) > 0));

	function at(colIdx: number, judgeId: string): JudgeCell | undefined {
		return grid[colIdx].rows.find((r) => r.judgeId === judgeId);
	}

	function outlier(colIdx: number, r: JudgeCell | undefined): boolean {
		const mean = grid[colIdx].agg?.meanNormalized;
		const n = r?.grade?.normalized;
		if (!r || (r.state !== 'done' && r.state !== 'outdated') || mean == null || n == null)
			return false;
		const scored = grid[colIdx].rows.filter((x) => x.state === 'done' || x.state === 'outdated');
		return scored.length > 1 && Math.abs(n - mean) > limit;
	}

	const stateWord: Record<JudgeCellState, string> = {
		done: 'graded',
		outdated: 'outdated',
		pending: 'pending',
		error: 'failed',
		cancelled: 'cancelled',
		missing: 'not graded'
	};
</script>

{#if !hasGrades}
	<p class="empty">No grades yet for this submission. Grade it to compare judges here.</p>
{:else}
	<Table
		class="jtable"
		dense
		borders="all"
		stickyFirstColumn
		aria-label={`Scores by judge for ${doc.filename}`}
		columns={[
			{ header: 'Judge', width: '15rem' },
			...cols.map((c) => ({
				header: c.criterion.title,
				align: 'center' as const,
				width: '5.5rem'
			})),
			{ header: 'Total', align: 'end' as const, width: '5rem' }
		]}
	>
		{#snippet head(col, i)}
			{#if i === 0 || i === cols.length + 1}
				{typeof col.header === 'string' ? col.header : ''}
			{:else}
				{@const c = cols[i - 1].criterion}
				<Tooltip
					text={`${[...cols[i - 1].path, c.title].join(' › ')} · scale ${c.scaleMin}–${c.scaleMax}`}
				>
					<span class="colhead">{c.title}</span>
				</Tooltip>
			{/if}
		{/snippet}
		{#each judges as j (j.id)}
			{@const jid = j.id}
			{@const jt = judgeTotal(
				leafIds.map((_, i) => at(i, jid)?.grade),
				leafIds,
				weights
			)}
			<tr>
				<th scope="row" class="jname">
					<span class="jl">
						<span class="jtop">
							<span class="label" title={j.label}>{j.label}</span>
							{#if j.persona}
								<Tag
									size="sm"
									variant="outlined"
									intent={stanceIntent[j.persona.stance]}
									title={`${personaShortName(j.persona)}${j.persona.role ? ` — ${j.persona.role}` : ''}`}
								>
									{stanceLabel(j.persona.stance)}
								</Tag>
							{/if}
						</span>
						<span class="muted meta">{j.providerLabel} · {j.model}</span>
					</span>
				</th>
				{#each grid as g, ci (g.c.criterion.id)}
					{@const r = at(ci, jid)}
					{@const out = outlier(ci, r)}
					<td class="sc">
						<button
							type="button"
							class="score"
							class:outlier={out}
							data-state={r?.state ?? 'missing'}
							aria-label={`${j.label}, ${g.c.criterion.title}: ${
								r?.grade && (r.state === 'done' || r.state === 'outdated')
									? fmtScore(r.grade.score)
									: '—'
							}, ${stateWord[r?.state ?? 'missing']}${out ? ', far from the mean' : ''}`}
							title={r?.note ?? (out ? 'Far from the other judges' : undefined)}
							onclick={() => onopen(g.c.criterion.id, jid)}
						>
							{#if r?.state === 'done' || r?.state === 'outdated'}
								{fmtScore(r.grade?.score)}
							{:else}
								<span class="muted">—</span>
							{/if}
							{#if r?.state === 'pending'}<Spinner size={10} />
							{:else if r?.state === 'outdated'}<span class="warn">
									<Icon name="history" size={11} />
								</span>
							{:else if r?.state === 'error'}<span class="err">
									<Icon name="error" size={11} />
								</span>
							{:else if r?.state === 'cancelled'}<span class="muted">
									<Icon name="ban" size={11} />
								</span>
							{/if}
						</button>
					</td>
				{/each}
				<td class="tot">
					{#if jt.total !== null}
						{jt.total.toFixed(1)}{#if !jt.complete}<span
								class="muted"
								title="Not all criteria graded by this judge"
							>
								*
							</span>{/if}
					{:else}—{/if}
				</td>
			</tr>
		{/each}
		<tr class="meanrow">
			<th scope="row" class="jname"><strong>Mean</strong></th>
			{#each grid as g (g.c.criterion.id)}
				<td class="sc">
					<button
						type="button"
						class="score mean"
						aria-label={`Mean, ${g.c.criterion.title}: ${fmtScore(g.agg?.meanScore)}${g.agg?.disagreement ? ', judges disagree' : ''}`}
						onclick={() => onopen(g.c.criterion.id)}
					>
						{fmtScore(g.agg?.meanScore)}
						{#if g.agg?.disagreement}<span class="warn">
								<Icon name="warning" size={11} />
							</span>{/if}
					</button>
				</td>
			{/each}
			<td class="tot">
				{#if total?.total != null}
					<strong>{total.total.toFixed(1)}</strong>{#if !total.complete}<span class="muted">
							*
						</span>{/if}
				{:else}—{/if}
			</td>
		</tr>
	</Table>
{/if}

<style>
	/* Size to the content (judge names + narrow score columns) instead of stretching. */
	:global(.jtable > table) {
		width: auto;
	}
	.empty {
		margin: var(--tr-space-2) 0;
		font-size: var(--tr-text-sm);
		color: var(--tr-on-surface-variant);
	}
	.colhead {
		display: inline-block;
		max-width: 9rem;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		vertical-align: bottom;
	}
	.jname {
		font-weight: 400;
		text-align: start;
	}
	.jl {
		display: flex;
		flex-direction: column;
		min-width: 0;
		padding-block: 2px;
	}
	.jtop {
		display: flex;
		align-items: center;
		gap: var(--tr-space-1);
		min-width: 0;
	}
	.label {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-weight: 600;
	}
	.meta {
		font-size: var(--tr-text-xs);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.muted {
		color: var(--tr-on-surface-variant);
	}
	.sc {
		padding: 0 !important;
	}
	.score {
		all: unset;
		box-sizing: border-box;
		width: 100%;
		height: 100%;
		min-height: 1.75rem;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 3px;
		cursor: pointer;
		font-variant-numeric: tabular-nums;
	}
	.score:hover {
		background: var(--tr-surface-container-high);
	}
	.score:focus-visible {
		box-shadow: var(--tr-focus-ring-inset);
	}
	.score.outlier {
		background: color-mix(in srgb, var(--tr-warning-container) 55%, transparent);
		color: var(--tr-on-warning-container);
		font-weight: 600;
	}
	.score.mean {
		font-weight: 600;
	}
	.meanrow > :global(*) {
		background: var(--tr-surface-container-low) !important;
		border-top: 2px solid var(--tr-outline-variant) !important;
	}
	.tot {
		text-align: end;
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
	.warn {
		display: inline-flex;
		color: var(--tr-warning-text, var(--tr-warning));
	}
	.err {
		display: inline-flex;
		color: var(--tr-danger-text, var(--tr-danger));
	}
</style>
