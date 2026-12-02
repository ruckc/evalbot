<script lang="ts">
	import {
		Button,
		Callout,
		EmptyState,
		Icon,
		MenuButton,
		ProgressBar,
		Spinner,
		Stat,
		Table,
		Tag,
		Toolbar,
		Tooltip,
		toasts
	} from '@ruckc/truss-ui';
	import { resolve } from '$app/paths';
	import CellDrawer from '#lib/components/CellDrawer.svelte';
	import { api, errorMessage } from '#lib/client/api';
	import { fmtScore, leaves } from '#lib/client/criteria';
	import { personaShortName, stanceLabel } from '#lib/client/personas';
	import { getRubricLive } from '#lib/client/live.svelte';
	import type { CellAggregate, Grade, PublicJudgeConfig } from '#lib/types';

	const getLive = getRubricLive();
	const live = $derived(getLive());

	const m = $derived(live.matrix);
	const cols = $derived(m ? leaves(m.criteria) : []);
	const docs = $derived(
		(m?.documents ?? []).toSorted((a, b) => a.filename.localeCompare(b.filename))
	);
	const enabledJudges = $derived((m?.judges ?? live.judges).filter((j) => j.enabled));
	const cellIndex = $derived.by(() => {
		const idx: Record<string, CellAggregate> = {};
		for (const c of m?.cells ?? []) idx[`${c.documentId}|${c.criterionId}`] = c;
		return idx;
	});
	const totals = $derived.by(() => {
		const t: Record<string, { total: number | null; complete: boolean }> = {};
		for (const s of m?.summaries ?? []) t[s.documentId] = s;
		return t;
	});

	const counts = $derived.by(() => {
		let graded = 0,
			stale = 0,
			disagree = 0,
			pending = 0;
		for (const c of m?.cells ?? []) {
			if (c.meanScore !== null) graded++;
			if (c.stale) stale++;
			if (c.disagreement) disagree++;
			if (c.pending) pending++;
		}
		return { graded, stale, disagree, pending, total: docs.length * cols.length };
	});

	const q = $derived(live.queue);
	const qTotal = $derived(q.queued + q.running + q.done + q.failed);
	const active = $derived(q.queued + q.running > 0);
	const qPct = $derived(qTotal ? ((q.done + q.failed) / qTotal) * 100 : 0);

	const blockReason = $derived(
		enabledJudges.length === 0
			? 'Enable at least one judge in Settings'
			: docs.length === 0
				? 'Upload submissions first'
				: cols.length === 0
					? 'Add criteria first'
					: undefined
	);

	let busy = $state<'all' | 'stale' | 'cancel' | null>(null);
	let drawerOpen = $state(false);
	let sel = $state<{ doc: string; crit: string } | null>(null);

	async function grade(kind: 'all' | 'stale') {
		busy = kind;
		try {
			const r = await api.grade(live.id, kind === 'stale' ? { onlyStale: true } : {});
			toasts.success(
				r.queued
					? `${r.queued} grading task${r.queued === 1 ? '' : 's'} queued`
					: 'Nothing to grade — everything is up to date'
			);
		} catch (e) {
			toasts.danger(errorMessage(e));
		} finally {
			busy = null;
		}
	}

	async function cancel() {
		busy = 'cancel';
		try {
			await api.cancelGrading(live.id);
			toasts.warning('Grading cancelled');
		} catch (e) {
			toasts.danger(errorMessage(e));
		} finally {
			busy = null;
		}
	}

	function open(doc: string, crit: string) {
		sel = { doc, crit };
		drawerOpen = true;
	}

	function chipIntent(g: Grade, hash: string) {
		if (g.status === 'error') return 'danger';
		if (g.status === 'queued' || g.status === 'running') return 'primary';
		if (g.criterionHash !== hash) return 'warning';
		const j = judgeById.get(g.judgeId);
		if (g.status === 'done' && j && g.judgeHash !== j.configHash) return 'warning';
		return 'neutral';
	}

	const judgeById = $derived(
		new Map<string, PublicJudgeConfig>((m?.judges ?? live.judges).map((j) => [j.id, j]))
	);

	/** "Claude · SME — Technical SME, Skeptical" */
	function judgeTitle(id: string) {
		const j = judgeById.get(id);
		if (!j?.persona) return live.judgeLabel(id);
		return `${j.label} — ${personaShortName(j.persona)}, ${stanceLabel(j.persona.stance)}`;
	}

	function initials(label: string) {
		const parts = label.split(/[\s\-_]+/).filter(Boolean);
		return (parts.length > 1 ? parts[0][0] + parts[1][0] : label.slice(0, 2)).toUpperCase();
	}

	function heat(n: number | null) {
		if (n === null) return undefined;
		// Tint by normalized score using surface + success/danger containers.
		return n >= 0.75 ? 'hi' : n >= 0.5 ? 'mid' : n >= 0.25 ? 'lo' : 'vlo';
	}
</script>

<div class="stack">
	<Toolbar label="Grading controls">
		<Button
			variant="filled"
			intent="primary"
			icon="play"
			loading={busy === 'all'}
			disabled={!!blockReason}
			disabledReason={blockReason}
			onclick={() => grade('all')}
		>
			Grade all
		</Button>
		<Button
			variant="outlined"
			icon="refresh"
			loading={busy === 'stale'}
			disabled={!!blockReason}
			disabledReason={blockReason}
			onclick={() => grade('stale')}
		>
			Regrade stale{counts.stale ? ` (${counts.stale})` : ''}
		</Button>
		<Button
			variant="outlined"
			intent="danger"
			icon="stop"
			loading={busy === 'cancel'}
			disabled={!active}
			onclick={cancel}
		>
			Cancel
		</Button>
		<MenuButton
			label="Export"
			icon="download"
			variant="minimal"
			items={[
				{ label: 'Results (CSV)', icon: 'table', href: api.exportUrl(live.id, 'csv') },
				{
					label: 'Rubric (JSON, re-importable)',
					icon: 'code',
					href: api.exportUrl(live.id, 'json')
				}
			]}
		/>
	</Toolbar>

	{#if active || q.failed > 0}
		<div class="queue">
			<ProgressBar
				value={qPct}
				intent={q.failed ? 'warning' : 'primary'}
				label="Grading progress"
				valueText={`${q.done} done, ${q.running} running, ${q.queued} queued, ${q.failed} failed`}
			/>
			<span class="qtext">
				{q.done} done · {q.running} running · {q.queued} queued{q.failed
					? ` · ${q.failed} failed`
					: ''}
			</span>
		</div>
	{/if}

	{#if enabledJudges.length === 0}
		<Callout intent="warning" title="No enabled judges">
			Add or enable a judge before grading.
			{#snippet actions()}
				<Button size="sm" variant="tonal" icon="cog" href={resolve('/settings')}>
					Open Settings
				</Button>
			{/snippet}
		</Callout>
	{/if}

	{#if !m}
		<div class="center"><Spinner label="Loading results" /></div>
	{:else if docs.length === 0}
		<EmptyState
			icon="file"
			title="No submissions to grade"
			description="Upload PDFs or Word (.docx) files, or a .zip containing one submission's files, on the Submissions tab."
		>
			{#snippet actions()}
				<Button
					href={resolve('/rubrics/[id]/documents', { id: live.id })}
					variant="filled"
					intent="primary"
					icon="upload"
				>
					Upload submissions
				</Button>
			{/snippet}
		</EmptyState>
	{:else if cols.length === 0}
		<EmptyState
			icon="list"
			title="No criteria"
			description="Add criteria on the Rubric tab, or ask the assistant to draft them."
		>
			{#snippet actions()}
				<Button
					href={resolve('/rubrics/[id]', { id: live.id })}
					variant="filled"
					intent="primary"
					icon="book"
				>
					Edit rubric
				</Button>
			{/snippet}
		</EmptyState>
	{:else}
		<div class="stats">
			<Stat label="Submissions" value={String(docs.length)} />
			<Stat label="Criteria" value={String(cols.length)} />
			<Stat label="Judges" value={String(enabledJudges.length)} />
			<Stat label="Cells graded" value={`${counts.graded} / ${counts.total}`} />
			<Stat label="Outdated" value={String(counts.stale)} />
			<Stat label="Disagreements" value={String(counts.disagree)} />
		</div>

		<div class="legend" aria-label="Legend">
			<span><Icon name="history" size={14} /> outdated</span>
			<span><Icon name="warning" size={14} /> judges disagree</span>
			<span><Spinner size={12} /> pending</span>
			<span><Icon name="error" size={14} /> error</span>
		</div>
		{#if enabledJudges.length > 1}
			<div class="legend" aria-label="Judges">
				{#each enabledJudges as j (j.id)}
					<span>
						<Tag size="sm" variant="outlined">{initials(j.label)}</Tag>
						{j.label}
						{#if j.persona}· {personaShortName(j.persona)} ({stanceLabel(j.persona.stance)}){/if}
					</span>
				{/each}
			</div>
		{/if}

		<Table
			dense
			borders="all"
			stickyHeader
			stickyFirstColumn
			maxHeight="calc(100dvh - 22rem)"
			columns={[
				{ header: 'Submission', width: '14rem' },
				...cols.map((c) => ({
					header: c.criterion.title,
					align: 'center' as const,
					width: '8.5rem'
				})),
				{ header: 'Total', align: 'end' as const, width: '6rem' }
			]}
		>
			{#snippet head(col, i)}
				{#if i === 0 || i === cols.length + 1}
					{typeof col.header === 'string' ? col.header : ''}
				{:else}
					{@const c = cols[i - 1]}
					<Tooltip
						text={`${[...c.path, c.criterion.title].join(' › ')} · weight ${c.criterion.weight} · scale ${c.criterion.scaleMin}–${c.criterion.scaleMax}`}
					>
						<span class="colhead">
							{c.criterion.title}
							{#if c.criterion.compileStatus === 'stale'}<Icon name="warning" size={12} />{/if}
						</span>
					</Tooltip>
				{/if}
			{/snippet}
			{#each docs as d (d.id)}
				{@const t = totals[d.id]}
				{@const nFiles = d.files?.length ?? 0}
				<tr>
					<th scope="row" class="docname" title={d.filename}>
						<span class="dnrow">
							<span class="dntext">{d.filename}</span>
							{#if nFiles > 1}
								<Tag
									size="sm"
									variant="outlined"
									icon="archive"
									title={(d.files ?? []).map((f) => f.filename).join('\n')}
								>
									{nFiles} files
								</Tag>
							{/if}
						</span>
					</th>
					{#each cols as c (c.criterion.id)}
						{@const cell = cellIndex[`${d.id}|${c.criterion.id}`]}
						<td class="cellwrap">
							<button
								type="button"
								class="cell"
								data-heat={heat(cell?.meanNormalized ?? null)}
								aria-label={`${d.filename}, ${c.criterion.title}: ${cell?.meanScore === null || !cell ? 'not graded' : fmtScore(cell.meanScore)}`}
								onclick={() => open(d.id, c.criterion.id)}
							>
								<span class="score">
									{fmtScore(cell?.meanScore)}
									{#if cell?.pending}<Spinner size={12} label="Pending" />{/if}
									{#if cell?.stale}<Icon name="history" size={12} title="Outdated" />{/if}
									{#if cell?.disagreement}<Icon
											name="warning"
											size={12}
											title="Judges disagree"
										/>{/if}
									{#if cell?.grades.some((g) => g.status === 'error')}<Icon
											name="error"
											size={12}
											title="Error"
										/>{/if}
								</span>
								{#if cell && cell.grades.length > 1}
									<span class="chips">
										{#each cell.grades as g (g.id)}
											<Tag
												size="sm"
												variant="outlined"
												intent={chipIntent(g, c.criterion.hash)}
												title={judgeTitle(g.judgeId)}
											>
												{initials(live.judgeLabel(g.judgeId))}
												{g.status === 'done' ? fmtScore(g.score) : g.status === 'error' ? '!' : '…'}
											</Tag>
										{/each}
									</span>
								{/if}
							</button>
						</td>
					{/each}
					<td class="total">
						{#if t?.total !== null && t?.total !== undefined}
							<strong>{t.total.toFixed(1)}</strong>
							{#if !t.complete}<span class="incomplete" title="Not all cells graded">*</span>{/if}
						{:else}—{/if}
					</td>
				</tr>
			{/each}
		</Table>
		<span class="foot">
			Totals are weighted 0–100 across graded leaf criteria (mean across judges). * = incomplete.
		</span>
	{/if}
</div>

<CellDrawer
	bind:open={drawerOpen}
	{live}
	documentId={sel?.doc ?? null}
	criterionId={sel?.crit ?? null}
/>

<style>
	.stack {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
	}
	.center {
		display: flex;
		justify-content: center;
		padding: var(--tr-space-8);
	}
	.queue {
		display: flex;
		align-items: center;
		gap: var(--tr-space-3);
	}
	.queue > :global(:first-child) {
		flex: 1;
	}
	.qtext {
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
		white-space: nowrap;
		font-variant-numeric: tabular-nums;
	}
	.stats {
		display: flex;
		flex-wrap: wrap;
		gap: var(--tr-space-6);
	}
	.legend {
		display: flex;
		flex-wrap: wrap;
		gap: var(--tr-space-4);
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
	}
	.legend span {
		display: inline-flex;
		align-items: center;
		gap: var(--tr-space-1);
	}
	.colhead {
		display: inline-flex;
		align-items: center;
		gap: 2px;
		max-width: 8rem;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.docname {
		font-weight: 600;
		max-width: 14rem;
		text-align: start;
	}
	.dnrow {
		display: flex;
		align-items: center;
		gap: var(--tr-space-1);
		min-width: 0;
	}
	.dntext {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.dnrow :global(> *:not(.dntext)) {
		flex: none;
	}
	.cellwrap {
		padding: 0 !important;
	}
	.cell {
		all: unset;
		box-sizing: border-box;
		width: 100%;
		min-height: var(--tr-row-h, 32px);
		padding: var(--tr-space-1);
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 2px;
		cursor: pointer;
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
		display: inline-flex;
		align-items: center;
		gap: 3px;
		font-weight: 600;
		font-variant-numeric: tabular-nums;
	}
	.chips {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		gap: 2px;
	}
	.total {
		text-align: end;
		font-variant-numeric: tabular-nums;
	}
	.incomplete {
		color: var(--tr-on-surface-variant);
	}
	.foot {
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
	}
</style>
