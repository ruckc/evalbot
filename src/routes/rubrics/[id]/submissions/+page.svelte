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
		SegmentedControl,
		Spinner,
		Table,
		Tabs,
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
	import JudgeLegend from '#lib/components/submissions/JudgeLegend.svelte';
	import SubmissionJudges from '#lib/components/submissions/SubmissionJudges.svelte';
	import SummaryCell from '#lib/components/submissions/SummaryCell.svelte';
	import SubmissionFiles from '#lib/components/submissions/SubmissionFiles.svelte';
	import SubmissionUpload from '#lib/components/submissions/SubmissionUpload.svelte';
	import TextViewerDialog from '#lib/components/submissions/TextViewerDialog.svelte';
	import IntegrityBadge from '#lib/components/submissions/IntegrityBadge.svelte';
	import SubmissionIntegrity from '#lib/components/submissions/SubmissionIntegrity.svelte';
	import { api, errorMessage } from '#lib/client/api';
	import { isolate } from '#lib/client/bidi';
	import { gradeCitesSuspect, screeningBlock } from '#lib/client/integrity';
	import {
		cellJudges,
		effectiveLeafWeights,
		shortJudgeLabels,
		type JudgeCell
	} from '#lib/client/cells';
	import { fmtScore, leaves } from '#lib/client/criteria';
	import {
		NO_SOURCE,
		approxPages,
		filesOf,
		gradeContentOutdated,
		gradingBlock,
		plural,
		type TextViewRequest
	} from '#lib/client/documents';
	import { personaShortName, stanceLabel } from '#lib/client/personas';
	import { getRubricLive } from '#lib/client/live.svelte';
	import { queue } from '#lib/client/queue.svelte';
	import { viewer } from '#lib/client/viewer.svelte';
	import { downloadUrl } from '#lib/client/download';
	import { reportSummaryStatus, summarizeForReport } from '#lib/report.remote';
	import { documentBudgets } from '#lib/documents.remote';
	import TooLargeDialog from '#lib/components/submissions/TooLargeDialog.svelte';
	import type {
		CellAggregate,
		Criterion,
		DocumentFile,
		EvalDocument,
		IntegritySummary,
		PublicJudgeConfig,
		SubmissionFit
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
	/** Cells where some judge cited hidden text or a flagged passage. */
	const suspectCells = $derived.by(() => {
		const s = new SvelteSet<string>();
		for (const c of m?.cells ?? [])
			if (c.grades.some(gradeCitesSuspect)) s.add(`${c.documentId}|${c.criterionId}`);
		return s;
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
		gradingBlock({
			enabledJudges: enabledJudges.length,
			submissions: docs.length,
			criteria: cols.length
		})
	);

	// ---------- toolbar actions ----------

	let busy = $state<'all' | 'stale' | 'cancel' | 'screen' | null>(null);
	let showUpload = $state(false);

	/** Why AI screening can't run (undefined when a screening model is configured and enabled). */
	const screenBlock = $derived(screeningBlock(live.integrity));

	// Settings may have changed on the Settings page since the workspace loaded.
	$effect(() => {
		void live.refreshSettings();
	});

	async function screenAll() {
		busy = 'screen';
		try {
			const r = await api.screenRubric(live.id);
			if (r.queued) queue.toastQueued(`Queued AI screening of ${plural(r.queued, 'submission')}`);
			else toasts.success('Nothing to screen — every submission is screened');
			void live.refreshDocuments();
		} catch (e) {
			toasts.danger(errorMessage(e));
		} finally {
			busy = null;
		}
	}

	// ---------- report summaries (remote functions) ----------
	const summaries = $derived(reportSummaryStatus(live.id));
	/** A remote function's error ({ status, body: { message } }) or any other thrown value. */
	function remoteMessage(e: unknown): string {
		const body =
			e && typeof e === 'object' && 'body' in e ? (e.body as { message?: unknown }) : null;
		return typeof body?.message === 'string' ? body.message : errorMessage(e);
	}

	async function summarize(documentIds?: string[]) {
		try {
			const r = await summarizeForReport({ rubricId: live.id, documentIds });
			if (r.queued)
				queue.toastQueued(
					`Queued ${r.queued === 1 ? '1 report summary' : `${r.queued} report summaries`}`
				);
			else if (r.upToDate)
				toasts.success('Every graded criterion already has an up-to-date summary');
			else toasts.warning('Nothing to summarize yet: grade the submissions first');
			void summaries.refresh();
		} catch (e) {
			toasts.danger(remoteMessage(e));
		}
	}

	// ---------- document budgets: submissions never cut; too-large ones are held back ----------
	const budgets = $derived(documentBudgets(live.id));
	let tooLargeOpen = $state(false);
	let tooLargeItems = $state<SubmissionFit[]>([]);

	function reviewTooLarge(items: SubmissionFit[]) {
		tooLargeItems = items;
		tooLargeOpen = true;
	}

	async function grade(kind: 'all' | 'stale') {
		busy = kind;
		try {
			const r = await api.grade(live.id, kind === 'stale' ? { onlyStale: true } : {});
			if (r.queued) queue.toastQueued(`Queued ${plural(r.queued, 'cell')}`);
			else if (!r.tooLarge.length) toasts.success('Nothing to grade — everything is up to date');
			if (r.tooLarge.length) reviewTooLarge(r.tooLarge);
			void budgets.refresh();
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
	type RowBusy = 'grade' | 'regrade' | 'cancel' | 'reprocess' | 'rescan' | 'screen';
	let rowBusy = $state<Record<string, RowBusy | undefined>>({});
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

	/** Updates a submission's integrity summary (after a finding review; counts cover open findings). */
	function putIntegrity(id: string, integrity: IntegritySummary) {
		live.putIntegrity(id, integrity);
	}

	async function withRow<T>(d: EvalDocument, kind: RowBusy, fn: () => Promise<T>) {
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
		return withRow(d, onlyStale ? 'grade' : 'regrade', () =>
			queue.gradeSubmission(live.id, d, onlyStale)
		);
	}

	async function regradeAll(d: EvalDocument) {
		const n = cols.length * enabledJudges.length;
		const ok = await dialogs.confirm(
			`Regrade all ${plural(n, 'cell')} for ${isolate(d.filename)}? Existing grades are replaced as new ones finish.`,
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
				toasts.success(`${plural(n, 'file')} added to ${isolate(d.filename)}${still}`);
				expanded.add(d.id);
			} else toasts.warning(`No skipped files of ${isolate(d.filename)} could be added${still}`);
		});
	}

	function rescan(d: EvalDocument) {
		return withRow(d, 'rescan', async () => {
			const doc = await api.rescanDocument(d.id);
			if (doc) putDoc(doc);
			else void live.refreshDocuments();
			toasts.success(`Rescanned ${isolate(d.filename)}`);
		});
	}

	function screen(d: EvalDocument) {
		return withRow(d, 'screen', async () => {
			const r = await api.screenDocument(d.id);
			if (!r.queued) {
				toasts.warning(`${isolate(d.filename)} is already queued for screening or not ready`);
				return;
			}
			if (r.document) putDoc(r.document);
			else
				putDoc({
					...d,
					screening: { status: 'queued', at: d.screening?.at ?? null, error: null }
				});
			queue.toastQueued(`Queued AI screening of ${isolate(d.filename)}`);
		});
	}

	/** Expands a submission on its Integrity tab. */
	function showIntegrity(d: EvalDocument) {
		detailTab = 'integrity';
		expanded.add(d.id);
	}

	async function remove(d: EvalDocument) {
		const n = filesOf(d).length;
		const ok = await dialogs.confirm(
			`Delete “${isolate(d.filename)}”${n > 1 ? ` (${n} files)` : ''} and all of its grades?`,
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
		const screeningActive = d.screening?.status === 'queued' || d.screening?.status === 'running';
		const screenWhy =
			screenBlock ??
			(notReady
				? 'This submission is not ready yet'
				: screeningActive
					? 'Screening is already queued'
					: undefined);
		items.push(
			{ divider: true },
			{
				label: 'Rescan integrity',
				icon: 'shield',
				description: 'Look again for hidden or AI-targeted content',
				disabled: d.status === 'processing',
				tooltip: d.status === 'processing' ? 'Wait until processing finishes' : undefined,
				onselect: () => void rescan(d)
			},
			{
				label: 'Screen with AI',
				icon: 'sparkles',
				disabled: !!screenWhy,
				tooltip: screenWhy,
				onselect: () => void screen(d)
			},
			{
				label: 'Show integrity findings',
				icon: 'list',
				meta: d.integrity?.findings ? String(d.integrity.findings) : undefined,
				onselect: () => showIntegrity(d)
			},
			{ divider: true }
		);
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
		const summary = api.exportUrl(live.id, 'pdf', { documentId: d.id, report: 'summary' });
		const detailed = api.exportUrl(live.id, 'pdf', { documentId: d.id, report: 'detailed' });
		items.push(
			{ divider: true },
			{
				label: 'Summarize for report',
				icon: 'sparkles',
				disabled: notReady,
				onselect: () => void summarize([d.id])
			},
			{
				label: 'Summary report (PDF)',
				icon: 'file-text',
				href: summary,
				onselect: () => downloadUrl(summary)
			},
			{
				label: 'Detailed report (PDF)',
				icon: 'file-text',
				href: detailed,
				onselect: () => downloadUrl(detailed)
			},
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
		const u = new URL(page.url.href);
		for (const k of ['view', 'file', 'page']) u.searchParams.delete(k);
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- the current (already resolved) URL, minus the deep-link params
		void replaceState(u, {});
	});

	const weights = $derived(effectiveLeafWeights(m?.criteria ?? []));
	const shortLabels = $derived(shortJudgeLabels(enabledJudges));

	/** Per cell: one entry per judge with its state (done / outdated / pending / error / cancelled / missing). */
	const rowsIndex = $derived.by(() => {
		const idx: Record<string, JudgeCell[]> = {};
		for (const d of docs)
			for (const c of cols) {
				const key = `${d.id}|${c.criterion.id}`;
				idx[key] = cellJudges(cellIndex[key], enabledJudges, c.criterion, d);
			}
		return idx;
	});

	/** "Claude · SME — Technical SME, Skeptical" */
	function judgeTitle(j: PublicJudgeConfig) {
		const base = `${j.label} (${j.providerLabel} · ${j.model})`;
		if (!j.persona) return base;
		return `${base} — ${personaShortName(j.persona)}, ${stanceLabel(j.persona.stance)}`;
	}

	// ---------- view: Summary | Per judge (URL ?judges=per, remembered in localStorage) ----------

	const VIEW_KEY = 'evalbot.submissions.judgesView';
	type JudgesView = 'summary' | 'per';
	function initialView(): JudgesView {
		if (page.url.searchParams.get('judges') === 'per') return 'per';
		if (page.url.searchParams.get('judges') === 'summary') return 'summary';
		try {
			return localStorage.getItem(VIEW_KEY) === 'per' ? 'per' : 'summary';
		} catch {
			return 'summary';
		}
	}
	let judgesView = $state<JudgesView>(initialView());
	const perJudge = $derived(judgesView === 'per' && enabledJudges.length > 0);

	function setView(v: string) {
		judgesView = v === 'per' ? 'per' : 'summary';
		try {
			localStorage.setItem(VIEW_KEY, judgesView);
		} catch {
			// storage unavailable: the URL still carries the choice
		}
		const u = new URL(page.url.href);
		if (judgesView === 'per') u.searchParams.set('judges', 'per');
		else u.searchParams.delete('judges');
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- the current (already resolved) URL with the view param
		void replaceState(u, page.state);
	}

	// ---------- expanded rows: Judges | Files (one choice for the whole page session) ----------

	type DetailTab = 'judges' | 'files' | 'integrity';
	let detailTab = $state<DetailTab | null>(null);
	function tabFor(d: EvalDocument): DetailTab {
		if (detailTab) return detailTab;
		return m?.cells.some((c) => c.documentId === d.id && c.grades.length > 0) ? 'judges' : 'files';
	}

	// ---------- cells ----------

	let drawerOpen = $state(false);
	let sel = $state<{ doc: string; crit: string; judge?: string } | null>(null);

	function open(doc: string, crit: string, judge?: string) {
		sel = { doc, crit, judge };
		drawerOpen = true;
	}

	const fmtJudgeScore = (r: JudgeCell | undefined) =>
		r && (r.state === 'done' || r.state === 'outdated') ? fmtScore(r.grade?.score) : '—';
	const stateWord: Record<JudgeCell['state'], string> = {
		done: 'graded',
		outdated: 'outdated',
		pending: 'pending',
		error: 'failed',
		cancelled: 'cancelled',
		missing: 'not graded'
	};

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
		{#if !screenBlock && docs.length}
			<Button
				variant="outlined"
				icon="sparkles"
				loading={busy === 'screen'}
				tooltip="Screen every submission for instructions aimed at AI judges"
				onclick={screenAll}
			>
				Screen all
			</Button>
		{/if}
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
		<SegmentedControl
			label="Judges view"
			size="sm"
			value={judgesView}
			options={[
				{ value: 'summary', label: 'Summary', icon: 'grid' },
				{ value: 'per', label: 'Per judge', icon: 'columns' }
			]}
			onchange={setView}
		/>
		<MenuButton
			label="Export"
			icon="download"
			variant="minimal"
			onpointerdown={() => void summaries.refresh()}
			onkeydown={() => void summaries.refresh()}
			items={[
				{
					label: 'Summarize for report',
					icon: 'sparkles',
					meta: summaries.current
						? `${summaries.current.ready}/${summaries.current.cells}${summaries.current.pending ? ` · ${summaries.current.pending} running` : ''}`
						: undefined,
					tooltip:
						'Have the report model summarize each submission × criterion that is missing an up-to-date summary (runs in the background; see Activity)',
					onselect: () => void summarize()
				},
				{
					label: 'Summary report (PDF)',
					icon: 'file-text',
					href: api.exportUrl(live.id, 'pdf', { report: 'summary' })
				},
				{
					label: 'Detailed report (PDF)',
					icon: 'file-text',
					href: api.exportUrl(live.id, 'pdf', { report: 'detailed' })
				},
				{ divider: true },
				{ label: 'Results (CSV)', icon: 'table', href: api.exportUrl(live.id, 'csv') },
				{
					label: 'Rubric (JSON, re-importable)',
					icon: 'code',
					href: api.exportUrl(live.id, 'json')
				}
			]}
		/>
	</Toolbar>

	{#if budgets.current?.oversized.length}
		{@const n = budgets.current.oversized.length}
		<Callout intent="warning" title="Some submissions are too large for some judges">
			{n === 1 ? '1 submission is' : `${n} submissions are`} longer than a judge's document budget. They
			are never cut, so those judges won't grade them until you leave out files (such as annexes) or raise
			the provider's Max document size in Settings → Providers.
			{#snippet actions()}
				<Button
					size="sm"
					variant="outlined"
					onclick={() => reviewTooLarge(budgets.current?.oversized ?? [])}
				>
					Review
				</Button>
			{/snippet}
		</Callout>
	{/if}
	{#if budgets.current?.cutGrades}
		{@const n = budgets.current.cutGrades}
		<Callout intent="warning" title="Grades made on cut documents">
			{n === 1 ? '1 grade was' : `${n} grades were`} made on submissions cut to fit a judge's budget,
			so the judge never saw the end of them. They're marked outdated: use Regrade stale to grade them
			again on the whole submission.
		</Callout>
	{/if}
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

	{#if queue.available && queue.paused}
		<div class="paused" role="status">
			<Icon name="pause" size={14} />
			<span class="ptext">Work queue paused — new grading will wait.</span>
			<Button
				size="sm"
				variant="minimal"
				intent="primary"
				icon="play"
				loading={queue.toggling}
				onclick={() => queue.setPaused(false)}
			>
				Resume
			</Button>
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

		<JudgeLegend
			judges={enabledJudges}
			short={perJudge ? shortLabels : undefined}
			strip={!perJudge}
		/>

		<Table
			class={perJudge ? 'matrix perjudge' : 'matrix'}
			dense
			borders="all"
			stickyHeader={!perJudge}
			stickyFirstColumn
			maxHeight="max(24rem, calc(100dvh - 20rem))"
			aria-label="Submissions and results"
			columns={perJudge
				? undefined
				: [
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
					{@render critHead(cols[i - 1])}
				{/if}
			{/snippet}
			{#if perJudge}
				<tr class="ghead">
					<th scope="col" class="corner">Submission</th>
					{#each cols as c (c.criterion.id)}
						<th scope="colgroup" colspan={enabledJudges.length + 1} class="group">
							{@render critHead(c)}
						</th>
					{/each}
					<th scope="col" class="corner-end">Total</th>
				</tr>
				<tr class="jhead">
					<td class="corner" aria-hidden="true"></td>
					{#each cols as c (c.criterion.id)}
						{#each enabledJudges as j (j.id)}
							<th scope="col" class="jcol">
								<Tooltip text={judgeTitle(j)}>
									<span class="jcode" aria-label={j.label}>{shortLabels.get(j.id)}</span>
								</Tooltip>
							</th>
						{/each}
						<th scope="col" class="jcol meancol">Mean</th>
					{/each}
					<td aria-hidden="true"></td>
				</tr>
			{/if}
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
								aria-label={`${isOpen ? 'Hide' : 'Show'} files of ${isolate(d.filename)}`}
								aria-expanded={isOpen}
								aria-controls={`files-${d.id}`}
								tooltip={false}
								onclick={() => toggle(d.id)}
							/>
							<div class="rhmain">
								<span class="dnrow" title={isolate(d.filename)}>
									<span class="src" title={src.title}>
										<Icon name={src.icon} size={13} />
										<span class="srclabel">{src.label}</span>
									</span>
									<span class="dntext"><bdi>{d.filename}</bdi></span>
								</span>
								<span class="dnmeta">
									<IntegrityBadge doc={d} onopen={() => showIntegrity(d)} />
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
										labels={{ progress: `Grading ${isolate(d.filename)}` }}
										valueText={`${st.pending} of ${plural(cols.length, 'cell')} pending`}
									/>
								{/if}
							</div>
							<Button
								size="sm"
								variant="minimal"
								icon="play"
								aria-label={`Grade missing & outdated cells of ${isolate(d.filename)}`}
								tooltip="Grade missing & outdated"
								loading={rb === 'grade'}
								disabled={!!gradeBlock}
								disabledReason={gradeBlock}
								onclick={() => gradeDoc(d, true)}
							/>
							<MenuButton
								label={`Actions for ${isolate(d.filename)}`}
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
						{@const key = `${d.id}|${c.criterion.id}`}
						{@const cell = cellIndex[key]}
						{@const jrows = rowsIndex[key] ?? []}
						{#if perJudge}
							{#each enabledJudges as j (j.id)}
								{@const r = jrows.find((x) => x.judgeId === j.id)}
								<td class="jcell">
									<button
										type="button"
										class="jbtn"
										data-state={r?.state ?? 'missing'}
										aria-label={`${isolate(d.filename)}, ${c.criterion.title}, ${j.label}: ${fmtJudgeScore(r)}, ${stateWord[r?.state ?? 'missing']}`}
										title={r?.note ?? undefined}
										onclick={() => open(d.id, c.criterion.id, j.id)}
									>
										{fmtJudgeScore(r)}
										{#if gradeCitesSuspect(r?.grade)}<span
												class="ico err"
												title="Cited hidden text or a flagged passage — possible manipulation"
											>
												⚠
											</span>{/if}
										{#if r?.state === 'pending'}<Spinner size={10} />
										{:else if r?.state === 'outdated'}<span class="ico warn">
												<Icon name="history" size={10} />
											</span>
										{:else if r?.state === 'error'}<span class="ico err">
												<Icon name="error" size={10} />
											</span>
										{:else if r?.state === 'cancelled'}<span class="ico muted">
												<Icon name="ban" size={10} />
											</span>
										{/if}
									</button>
								</td>
							{/each}
							<td class="jcell meancell">
								<button
									type="button"
									class="jbtn mean"
									data-heat={heat(cell?.meanNormalized ?? null)}
									aria-label={`${isolate(d.filename)}, ${c.criterion.title}: mean ${fmtScore(cell?.meanScore)}${cell?.disagreement ? ', judges disagree' : ''}`}
									onclick={() => open(d.id, c.criterion.id)}
								>
									{fmtScore(cell?.meanScore)}
									{#if cell?.disagreement}<span class="ico warn">
											<Icon name="warning" size={10} />
										</span>{/if}
								</button>
							</td>
						{:else}
							<td class="cellwrap">
								<SummaryCell
									{cell}
									rows={jrows}
									suspect={suspectCells.has(key)}
									criterion={c.criterion}
									name={`${isolate(d.filename)}, ${c.criterion.title}`}
									onopen={() => open(d.id, c.criterion.id)}
								/>
							</td>
						{/if}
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
						<td colspan={perJudge ? cols.length * (enabledJudges.length + 1) + 2 : cols.length + 2}>
							<div class="detailin">
								<Tabs
									label={`Details of ${isolate(d.filename)}`}
									value={tabFor(d)}
									onchange={(v: string) =>
										(detailTab = v === 'files' || v === 'integrity' ? v : 'judges')}
									tabs={[
										{ id: 'judges', label: 'Judges', icon: 'users' },
										{ id: 'files', label: `Files (${filesOf(d).length})`, icon: 'file' },
										{
											id: 'integrity',
											label: d.integrity?.findings
												? `Integrity (${d.integrity.findings})`
												: 'Integrity',
											icon: 'shield'
										}
									]}
								>
									{#snippet panel(tab: string)}
										<div class="tabpanel">
											{#if tab === 'integrity'}
												<SubmissionIntegrity
													doc={d}
													{screenBlock}
													rescanning={rb === 'rescan'}
													screening={rb === 'screen'}
													onrescan={() => rescan(d)}
													onscreen={() => screen(d)}
													onreviewed={(integrity: IntegritySummary) =>
														putIntegrity(d.id, integrity)}
													onregrade={() => void gradeDoc(d, true)}
													regradeBlock={gradeBlock}
													regrading={rb === 'grade'}
												/>
											{:else if tab === 'judges'}
												<SubmissionJudges
													doc={d}
													{cols}
													cell={(docId: string, critId: string) => cellIndex[`${docId}|${critId}`]}
													judges={enabledJudges}
													{weights}
													total={t}
													disagreementThreshold={live.disagreementThreshold}
													onopen={(critId: string, judgeId?: string) => open(d.id, critId, judgeId)}
												/>
											{:else}
												<SubmissionFiles
													doc={d}
													outdated={st.outdated && !st.pending}
													reprocessing={rb === 'reprocess'}
													regrading={rb === 'grade'}
													onviewtext={(fileId?: string) => viewText(d, fileId)}
													onadd={() => (addTarget = d)}
													onreprocess={() => reprocess(d)}
													onregrade={() => void gradeDoc(d, true)}
													onchanged={(doc: EvalDocument) => {
														putDoc(doc);
														expanded.add(doc.id);
													}}
												/>
											{/if}
										</div>
									{/snippet}
								</Tabs>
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

{#snippet critHead(c: { criterion: Criterion; path: string[] })}
	<Tooltip
		text={`${[...c.path, c.criterion.title].join(' › ')} · weight ${c.criterion.weight} · scale ${c.criterion.scaleMin}–${c.criterion.scaleMax}`}
	>
		<span class="colhead">
			{c.criterion.title}
			{#if c.criterion.compileStatus === 'stale'}<Icon name="warning" size={12} />{/if}
		</span>
	</Tooltip>
{/snippet}

<TextViewerDialog request={textReq} />
<TooLargeDialog bind:open={tooLargeOpen} bind:items={tooLargeItems} rubricId={live.id} />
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
	judgeId={sel?.judge ?? null}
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
	.paused {
		display: flex;
		align-items: center;
		gap: var(--tr-space-2);
		flex-wrap: wrap;
		padding: 2px var(--tr-space-3);
		border: 1px solid var(--tr-warning);
		border-radius: var(--tr-radius-md, 6px);
		background: var(--tr-warning-container);
		color: var(--tr-warning-text);
		font-size: var(--tr-text-sm);
	}
	.paused .ptext {
		flex: 1;
		min-width: 0;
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
	/* Per-judge view: two header rows (criterion groups, then judges) pinned while scrolling. */
	.stack :global(.matrix.perjudge tr.ghead > *) {
		position: sticky;
		top: 0;
		z-index: 2;
		height: 26px;
		background: var(--tr-surface-container);
		color: var(--tr-on-surface-variant);
		font-size: var(--tr-text-sm);
		font-weight: 600;
		white-space: nowrap;
	}
	.stack :global(.matrix.perjudge tr.jhead > *) {
		position: sticky;
		top: 26px;
		z-index: 2;
		height: 22px;
		background: var(--tr-surface-container);
		color: var(--tr-on-surface-variant);
		font-size: var(--tr-text-xs);
		font-weight: 600;
		border-bottom: 1px solid var(--tr-outline-variant);
	}
	.stack :global(.matrix.perjudge tr.ghead > :first-child),
	.stack :global(.matrix.perjudge tr.jhead > :first-child) {
		z-index: 3;
		text-align: start;
		min-width: min(21rem, 62vw);
		width: min(21rem, 62vw);
	}
	.group {
		text-align: center;
	}
	.corner-end {
		text-align: end;
		min-width: 6rem;
	}
	.jcol {
		min-width: 2.4rem;
		padding: 0 2px !important;
		text-align: center;
	}
	.jcode {
		letter-spacing: 0.02em;
	}
	.meancol {
		min-width: 3rem;
	}
	.jcell {
		padding: 0 !important;
	}
	.jbtn {
		all: unset;
		box-sizing: border-box;
		width: 100%;
		min-height: var(--tr-row-h, 32px);
		padding: 0 2px;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 2px;
		cursor: pointer;
		font-variant-numeric: tabular-nums;
		font-size: var(--tr-text-sm);
	}
	.jbtn:hover {
		background: var(--tr-surface-container-high);
	}
	.jbtn:focus-visible {
		box-shadow: var(--tr-focus-ring-inset);
	}
	.jbtn[data-state='missing'],
	.jbtn[data-state='cancelled'] {
		color: var(--tr-on-surface-variant);
	}
	.jbtn.mean {
		font-weight: 600;
	}
	.jbtn.mean[data-heat='hi'] {
		background: var(--tr-success-container);
		color: var(--tr-on-success-container);
	}
	.jbtn.mean[data-heat='mid'] {
		background: var(--tr-surface-container);
	}
	.jbtn.mean[data-heat='lo'] {
		background: var(--tr-warning-container);
		color: var(--tr-on-warning-container);
	}
	.jbtn.mean[data-heat='vlo'] {
		background: var(--tr-danger-container);
		color: var(--tr-on-danger-container);
	}
	.stack :global(.matrix.perjudge td.meancell) {
		border-inline-end: 2px solid var(--tr-outline-variant);
	}
	.ico {
		display: inline-flex;
	}
	.ico.warn {
		color: var(--tr-warning-text, var(--tr-warning));
	}
	.ico.err {
		color: var(--tr-danger-text, var(--tr-danger));
	}
	.ico.muted {
		color: var(--tr-on-surface-variant);
	}
	.tabpanel {
		padding-block: var(--tr-space-2);
		min-width: 0;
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
