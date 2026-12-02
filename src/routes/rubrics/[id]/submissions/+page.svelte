<script lang="ts">
	// Submissions: upload, manage and grade submissions, with the results matrix (one row per
	// submission, one column per leaf criterion). Replaces the former Submissions + Results tabs.
	import {
		Button,
		Callout,
		Icon,
		MenuButton,
		Panel,
		ProgressBar,
		Spinner,
		Table,
		Tag,
		Toolbar,
		Tooltip,
		dialogs,
		toasts,
		type MenuEntry
	} from '@ruckc/truss-ui';
	import { SvelteSet } from 'svelte/reactivity';
	import { replaceState } from '$app/navigation';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import CellDrawer from '#lib/components/CellDrawer.svelte';
	import AddFilesDialog from '#lib/components/submissions/AddFilesDialog.svelte';
	import SubmissionFiles from '#lib/components/submissions/SubmissionFiles.svelte';
	import SubmissionUpload from '#lib/components/submissions/SubmissionUpload.svelte';
	import TextViewerDialog from '#lib/components/submissions/TextViewerDialog.svelte';
	import { api, errorMessage } from '#lib/client/api';
	import { fmtScore, leaves } from '#lib/client/criteria';
	import {
		NO_SOURCE,
		approxPages,
		filesOf,
		gradeContentOutdated,
		plural,
		type TextViewRequest
	} from '#lib/client/documents';
	import { personaShortName, stanceLabel } from '#lib/client/personas';
	import { getRubricLive } from '#lib/client/live.svelte';
	import { viewer } from '#lib/client/viewer.svelte';
	import { downloadUrl } from '#lib/client/download';
	import type {
		CellAggregate,
		DocumentFile,
		EvalDocument,
		Grade,
		PublicJudgeConfig
	} from '#lib/types';

	const getLive = getRubricLive();
	const live = $derived(getLive());

	const m = $derived(live.matrix);
	const cols = $derived(m ? leaves(m.criteria) : []);
	const docs = $derived(live.documents.toSorted((a, b) => a.filename.localeCompare(b.filename)));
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

	/** Per submission: pending cells, and whether any grade was made on older file content. */
	const docState = $derived.by(() => {
		const byDoc = new Map(docs.map((d) => [d.id, d]));
		const s: Record<string, { pending: number; outdated: boolean }> = {};
		for (const d of docs) s[d.id] = { pending: 0, outdated: false };
		for (const c of m?.cells ?? []) {
			const st = s[c.documentId];
			const d = byDoc.get(c.documentId);
			if (!st || !d) continue;
			if (c.pending) st.pending++;
			if (!st.outdated && c.grades.some((g) => g.status === 'done' && gradeContentOutdated(g, d)))
				st.outdated = true;
		}
		return s;
	});

	const counts = $derived.by(() => {
		let graded = 0,
			stale = 0,
			disagree = 0;
		for (const c of m?.cells ?? []) {
			if (c.meanScore !== null) graded++;
			if (c.stale) stale++;
			if (c.disagreement) disagree++;
		}
		return { graded, stale, disagree, total: docs.length * cols.length };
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

	// ---------- toolbar actions ----------

	let busy = $state<'all' | 'stale' | 'cancel' | null>(null);
	let showUpload = $state(false);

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

	// ---------- per-submission actions ----------

	const expanded = new SvelteSet<string>();
	let rowBusy = $state<Record<string, 'grade' | 'regrade' | 'cancel' | 'reprocess' | undefined>>(
		{}
	);
	let textReq = $state<TextViewRequest | null>(null);
	let addTarget = $state<EvalDocument | null>(null);
	const viewText = (doc: EvalDocument, fileId?: string, page?: number) =>
		(textReq = { doc, fileId, page });

	function toggle(id: string) {
		if (expanded.has(id)) expanded.delete(id);
		else expanded.add(id);
	}

	/** Replaces a submission in the live store with the server's copy. */
	function putDoc(d: EvalDocument) {
		live.documents = [...live.documents.filter((x) => x.id !== d.id), d];
		live.scheduleResults(300);
	}

	async function withRow<T>(
		d: EvalDocument,
		kind: 'grade' | 'regrade' | 'cancel' | 'reprocess',
		fn: () => Promise<T>
	) {
		rowBusy = { ...rowBusy, [d.id]: kind };
		try {
			return await fn();
		} catch (e) {
			toasts.danger(errorMessage(e));
		} finally {
			rowBusy = { ...rowBusy, [d.id]: undefined };
		}
	}

	function gradeDoc(d: EvalDocument, onlyStale: boolean) {
		return withRow(d, onlyStale ? 'grade' : 'regrade', async () => {
			const r = await api.grade(live.id, { documentIds: [d.id], onlyStale });
			if (r.queued) toasts.success(`Queued ${plural(r.queued, 'cell')} for ${d.filename}`);
			else toasts.success('Nothing to grade — all cells are up to date');
		});
	}

	async function regradeAll(d: EvalDocument) {
		const n = cols.length * enabledJudges.length;
		const ok = await dialogs.confirm(
			`Regrade all ${plural(n, 'cell')} for ${d.filename}? Existing grades are replaced as new ones finish.`,
			{ title: 'Regrade everything', okLabel: 'Regrade' }
		);
		if (ok) await gradeDoc(d, false);
	}

	function cancelDoc(d: EvalDocument) {
		return withRow(d, 'cancel', async () => {
			const r = await api.cancelQueue({ documentId: d.id });
			toasts.success(`Cancelled ${r.cancelled}`);
			live.scheduleResults(200);
		});
	}

	function reprocess(d: EvalDocument) {
		return withRow(d, 'reprocess', async () => {
			const r = await api.reprocessDocument(d.id);
			putDoc(r.document);
			const n = r.added.length;
			const still = r.stillSkipped ? ` · ${r.stillSkipped} still skipped` : '';
			if (n) {
				toasts.success(`${plural(n, 'file')} added to ${d.filename}${still}`);
				expanded.add(d.id);
			} else toasts.warning(`No skipped files of ${d.filename} could be added${still}`);
		});
	}

	async function remove(d: EvalDocument) {
		const n = filesOf(d).length;
		const ok = await dialogs.confirm(
			`Delete “${d.filename}”${n > 1 ? ` (${n} files)` : ''} and all of its grades?`,
			{ title: 'Delete submission', intent: 'danger', okLabel: 'Delete' }
		);
		if (!ok) return;
		try {
			await api.deleteDocument(d.id);
			live.documents = live.documents.filter((x) => x.id !== d.id);
			expanded.delete(d.id);
			live.scheduleResults(100);
		} catch (e) {
			toasts.danger(errorMessage(e));
		}
	}

	function singleFile(d: EvalDocument): DocumentFile | undefined {
		const files = filesOf(d);
		return files.length === 1 ? files[0] : undefined;
	}

	function rowMenu(d: EvalDocument): MenuEntry[] {
		const st = docState[d.id];
		const notReady = d.status !== 'ready';
		const gradeBlock = blockReason ?? (notReady ? 'This submission is not ready yet' : undefined);
		const only = singleFile(d);
		const files = filesOf(d);
		const items: MenuEntry[] = [
			{
				label: 'Grade missing & outdated',
				icon: 'play',
				disabled: !!gradeBlock,
				tooltip: gradeBlock,
				onselect: () => void gradeDoc(d, true)
			},
			{
				label: 'Regrade everything',
				icon: 'refresh',
				disabled: !!gradeBlock,
				tooltip: gradeBlock,
				onselect: () => void regradeAll(d)
			}
		];
		if (st?.pending)
			items.push({
				label: 'Cancel pending',
				icon: 'stop',
				meta: String(st.pending),
				onselect: () => void cancelDoc(d)
			});
		items.push(
			{ divider: true },
			{
				label: 'Add files',
				icon: 'file-plus',
				disabled: d.status === 'processing',
				tooltip: d.status === 'processing' ? 'Wait until processing finishes' : undefined,
				onselect: () => (addTarget = d)
			}
		);
		if (d.skipped?.length)
			items.push({
				label: 'Reprocess skipped files',
				icon: 'refresh',
				disabled: !d.hasSource || d.status === 'processing',
				tooltip: !d.hasSource ? NO_SOURCE : undefined,
				onselect: () => void reprocess(d)
			});
		items.push({
			label: 'View text',
			icon: 'eye',
			disabled: notReady,
			tooltip: notReady ? 'Text is not available yet' : undefined,
			onselect: () => viewText(d)
		});
		const pdf = files.find((f) => f.kind !== 'docx' && f.status === 'ready');
		if (pdf)
			items.push({
				label: 'Open in viewer',
				icon: 'file',
				disabled: notReady,
				tooltip: notReady ? 'This submission is not ready yet' : undefined,
				onselect: () => viewer.show({ doc: d, fileId: (only ?? pdf).id })
			});
		if (only) {
			const url = api.documentFilePageUrl(d.id, only.id);
			items.push({
				label: 'Download',
				icon: 'download',
				href: url,
				onselect: () => downloadUrl(url, only.filename)
			});
		}
		items.push(
			{ divider: true },
			{ label: 'Delete', icon: 'trash', danger: true, onselect: () => void remove(d) }
		);
		return items;
	}

	function sourceIcon(d: EvalDocument) {
		if (d.source === 'zip') return { icon: 'archive', label: 'ZIP', title: 'Uploaded as a .zip' };
		if (singleFile(d)?.kind === 'docx')
			return { icon: 'file', label: 'DOCX', title: 'Uploaded as a Word (.docx) file' };
		return { icon: 'file', label: 'PDF', title: 'Uploaded as a PDF' };
	}

	function docMeta(d: EvalDocument) {
		const files = filesOf(d);
		const approx = files.some(approxPages);
		const parts = [plural(files.length, 'file')];
		if (d.pageCount) parts.push(`${approx ? '~' : ''}${plural(d.pageCount, 'page')}`);
		return parts.join(' · ');
	}

	function oncreated(created: EvalDocument[]) {
		for (const d of created) if (d.source === 'zip' && d.skipped?.length) expanded.add(d.id);
	}

	// Deep link from evidence: ?view=<docId>&file=<fileId>&page=<n> opens the text viewer there.
	let deepLinked = false;
	$effect(() => {
		if (deepLinked) return;
		const qs = page.url.searchParams;
		const id = qs.get('view');
		if (!id) return;
		const d = live.documents.find((x) => x.id === id);
		if (!d) {
			if (!live.loading) deepLinked = true;
			return;
		}
		deepLinked = true;
		const fileId = qs.get('file') ?? undefined;
		const p = Number(qs.get('page')) || undefined;
		if (fileId) expanded.add(d.id);
		viewText(d, fileId, p);
		// Drop the deep-link params so a reload doesn't reopen the viewer.
		void replaceState(resolve('/rubrics/[id]/submissions', { id: live.id }), {});
	});

	// ---------- cells ----------

	let drawerOpen = $state(false);
	let sel = $state<{ doc: string; crit: string } | null>(null);

	function open(doc: string, crit: string) {
		sel = { doc, crit };
		drawerOpen = true;
	}

	const judgeById = $derived(
		new Map<string, PublicJudgeConfig>((m?.judges ?? live.judges).map((j) => [j.id, j]))
	);

	function chipIntent(g: Grade, hash: string) {
		if (g.status === 'error') return 'danger';
		if (g.status === 'queued' || g.status === 'running') return 'primary';
		if (g.criterionHash !== hash) return 'warning';
		const j = judgeById.get(g.judgeId);
		if (g.status === 'done' && j && g.judgeHash !== j.configHash) return 'warning';
		return 'neutral';
	}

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
		return n >= 0.75 ? 'hi' : n >= 0.5 ? 'mid' : n >= 0.25 ? 'lo' : 'vlo';
	}
</script>

<div class="stack">
	<Toolbar label="Submission controls">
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
		{#if docs.length}
			<Button
				variant={showUpload ? 'tonal' : 'outlined'}
				icon="upload"
				pressed={showUpload}
				aria-controls="upload-zone"
				onclick={() => (showUpload = !showUpload)}
			>
				Upload
			</Button>
		{/if}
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

	{#if live.loading && !docs.length}
		<div class="center"><Spinner label="Loading submissions" /></div>
	{:else if docs.length === 0}
		<Panel
			title="Upload submissions"
			subtitle="Each submission is graded against every leaf criterion by every enabled judge. Upload PDFs or Word (.docx) files, or a .zip containing one submission's files."
		>
			<SubmissionUpload {oncreated} />
		</Panel>
	{:else}
		{#if showUpload}
			<div id="upload-zone">
				<SubmissionUpload compact {oncreated} />
			</div>
		{/if}

		{#if cols.length === 0 && m}
			<Callout intent="primary" icon="list" title="No criteria yet">
				Add criteria on the Rubric tab, or ask the assistant to draft them, before grading.
				{#snippet actions()}
					<Button
						size="sm"
						variant="tonal"
						icon="book"
						href={resolve('/rubrics/[id]', { id: live.id })}
					>
						Edit rubric
					</Button>
				{/snippet}
			</Callout>
		{/if}

		<dl class="stats" aria-label="Summary">
			{#each [{ k: 'Submissions', v: String(docs.length) }, { k: 'Criteria', v: String(cols.length) }, { k: 'Judges', v: String(enabledJudges.length) }, { k: 'Cells graded', v: `${counts.graded} / ${counts.total}` }, { k: 'Outdated', v: String(counts.stale) }, { k: 'Disagreements', v: String(counts.disagree) }] as st (st.k)}
				<div class="stat">
					<dt>{st.k}</dt>
					<dd>{st.v}</dd>
				</div>
			{/each}
		</dl>

		<div class="legend" aria-label="Legend">
			<span><Icon name="history" size={14} /> outdated</span>
			<span><Icon name="warning" size={14} /> judges disagree</span>
			<span><Spinner size={12} /> pending</span>
			<span><Icon name="error" size={14} /> error</span>
			{#if enabledJudges.length > 1}
				{#each enabledJudges as j (j.id)}
					<span>
						<Tag size="sm" variant="outlined">{initials(j.label)}</Tag>
						{j.label}
						{#if j.persona}· {personaShortName(j.persona)} ({stanceLabel(j.persona.stance)}){/if}
					</span>
				{/each}
			{/if}
		</div>

		<Table
			class="matrix"
			dense
			borders="all"
			stickyHeader
			stickyFirstColumn
			maxHeight="max(24rem, calc(100dvh - 20rem))"
			aria-label="Submissions and results"
			columns={[
				{ header: 'Submission', width: 'min(21rem, 62vw)' },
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
				{@const st = docState[d.id] ?? { pending: 0, outdated: false }}
				{@const src = sourceIcon(d)}
				{@const isOpen = expanded.has(d.id)}
				{@const rb = rowBusy[d.id]}
				{@const gradeBlock =
					blockReason ?? (d.status !== 'ready' ? 'This submission is not ready yet' : undefined)}
				<tr class:open={isOpen}>
					<th scope="row" class="docname">
						<div class="rh">
							<Button
								size="sm"
								variant="minimal"
								icon={isOpen ? 'chevron-down' : 'chevron-right'}
								aria-label={`${isOpen ? 'Hide' : 'Show'} files of ${d.filename}`}
								aria-expanded={isOpen}
								aria-controls={`files-${d.id}`}
								tooltip={false}
								onclick={() => toggle(d.id)}
							/>
							<div class="rhmain">
								<span class="dnrow" title={d.filename}>
									<span class="src" title={src.title}>
										<Icon name={src.icon} size={13} />
										<span class="srclabel">{src.label}</span>
									</span>
									<span class="dntext">{d.filename}</span>
								</span>
								<span class="dnmeta">
									<span class="muted">{docMeta(d)}</span>
									{#if d.status === 'processing'}
										<Tag size="sm" intent="primary">
											{#snippet iconSnippet()}<Spinner size={10} />{/snippet}
											Processing
										</Tag>
									{:else if d.status === 'error'}
										<Tag size="sm" intent="danger" icon="error" title={d.error ?? undefined}>
											Error
										</Tag>
									{/if}
									{#if d.skipped?.length}
										<Tag
											size="sm"
											intent="warning"
											icon="warning"
											title={`${plural(d.skipped.length, 'file')} skipped`}
										>
											{d.skipped.length} skipped
										</Tag>
									{/if}
									{#if st.outdated && !st.pending}
										<Tag
											size="sm"
											intent="warning"
											icon="history"
											title="Files changed since this submission was graded"
										>
											Outdated
										</Tag>
									{/if}
								</span>
								{#if st.pending && cols.length}
									<ProgressBar
										class="rowprog"
										size="sm"
										value={((cols.length - st.pending) / cols.length) * 100}
										labels={{ progress: `Grading ${d.filename}` }}
										valueText={`${st.pending} of ${plural(cols.length, 'cell')} pending`}
									/>
								{/if}
							</div>
							<Button
								size="sm"
								variant="minimal"
								icon="play"
								aria-label={`Grade missing & outdated cells of ${d.filename}`}
								tooltip="Grade missing & outdated"
								loading={rb === 'grade'}
								disabled={!!gradeBlock}
								disabledReason={gradeBlock}
								onclick={() => gradeDoc(d, true)}
							/>
							<MenuButton
								label={`Actions for ${d.filename}`}
								icon="more"
								iconOnly
								tooltip="Actions"
								size="sm"
								variant="minimal"
								align="start"
								items={rowMenu(d)}
							/>
						</div>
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
				{#if isOpen}
					<tr class="detail" id={`files-${d.id}`}>
						<td colspan={cols.length + 2}>
							<div class="detailin">
								<SubmissionFiles
									doc={d}
									outdated={st.outdated && !st.pending}
									reprocessing={rb === 'reprocess'}
									regrading={rb === 'grade'}
									onviewtext={(fileId?: string) => viewText(d, fileId)}
									onadd={() => (addTarget = d)}
									onreprocess={() => reprocess(d)}
									onregrade={() => gradeDoc(d, true)}
									onchanged={(doc: EvalDocument) => {
										putDoc(doc);
										expanded.add(doc.id);
									}}
								/>
							</div>
						</td>
					</tr>
				{/if}
			{/each}
		</Table>
		<span class="foot">
			Totals are weighted 0–100 across graded leaf criteria (mean across judges). * = incomplete.
		</span>
	{/if}
</div>

<TextViewerDialog request={textReq} />
<AddFilesDialog
	bind:target={addTarget}
	documents={live.documents}
	onchange={(doc: EvalDocument, added: boolean) => {
		putDoc(doc);
		if (added) expanded.add(doc.id);
	}}
/>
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
		min-width: 0;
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
		gap: var(--tr-space-1) var(--tr-space-5);
		margin: 0;
	}
	.stat {
		display: flex;
		flex-direction: column-reverse;
	}
	.stat dt {
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
	}
	.stat dd {
		margin: 0;
		font-size: var(--tr-text-lg, 1.125rem);
		font-weight: 600;
		font-variant-numeric: tabular-nums;
	}
	.legend {
		display: flex;
		flex-wrap: wrap;
		gap: var(--tr-space-1) var(--tr-space-4);
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
	}
	.legend span {
		display: inline-flex;
		align-items: center;
		gap: var(--tr-space-1);
	}
	/* The matrix frame scrolls sideways; the expanded row's content stays in view (container width). */
	.stack :global(.matrix) {
		container-type: inline-size;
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
		font-weight: 400;
		text-align: start;
		padding-inline-start: 2px;
	}
	.rh {
		display: flex;
		align-items: center;
		gap: 2px;
		min-width: 0;
	}
	.rh > :global(*) {
		flex: none;
	}
	.rhmain {
		flex: 1 1 auto !important;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 2px;
	}
	.dnrow {
		display: flex;
		align-items: center;
		gap: var(--tr-space-1);
		min-width: 0;
	}
	.src {
		display: inline-flex;
		align-items: center;
		gap: 2px;
		flex: none;
		font-size: var(--tr-text-xs);
		font-weight: 600;
		color: var(--tr-on-surface-variant);
	}
	.srclabel {
		letter-spacing: 0.02em;
	}
	.dntext {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-weight: 600;
	}
	.dnmeta {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 2px var(--tr-space-1);
		font-size: var(--tr-text-xs);
	}
	.muted {
		color: var(--tr-on-surface-variant);
	}
	.rhmain :global(.rowprog) {
		max-width: 12rem;
	}
	tr.detail > td {
		background: var(--tr-surface-container-low);
		padding: 0 !important;
	}
	/* Override the sticky first column for the full-width row; its content sticks instead. */
	.stack :global(.matrix tr.detail > td:first-child) {
		position: static;
		background: var(--tr-surface-container-low);
	}
	.detailin {
		position: sticky;
		inset-inline-start: 0;
		box-sizing: border-box;
		width: 100cqi;
		padding: var(--tr-space-1) var(--tr-space-3);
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
