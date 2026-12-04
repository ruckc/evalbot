<!--
	In-app document viewer. PDFs are shown with @ruckc/truss-pdf's PdfViewer (hardened pdf.js: one page
	at a time, whole-page paging, fit page / fit width, selectable text, quote and region jumps,
	annotation overlays); Word files show their extracted text per page (TextPages). A cited quote is
	highlighted, with found / partial / missing reported.

	Review mode: a panel beside the page (FindingsPanel, on truss-pdf's ReviewPanel) lists the file's
	integrity findings; findings with a location are overlaid on the page, colour-coded by severity, and
	can be stepped through and accepted / dismissed / reopened with the same semantics as the Integrity
	tab (FindingReviews).
-->
<script module lang="ts">
	/** Whether the reader keeps the findings panel open (remembered while the page is loaded). */
	let panelPref = true;
</script>

<script lang="ts">
	import { Button, Dialog, EmptyState, Select, Spinner, Tag, Toaster } from '@ruckc/truss-ui';
	import {
		PdfViewer,
		type PdfGoToResult,
		type PdfTarget,
		type ReviewViewer
	} from '@ruckc/truss-pdf';
	import { tick, untrack } from 'svelte';
	import { api, errorMessage } from '#lib/client/api';
	import { approxPages, filesOf, kindLabel, textViewerHref } from '#lib/client/documents';
	import { FindingReviews } from '#lib/client/finding-review.svelte';
	import {
		filterFindings,
		findingKey,
		findingsInPageOrder,
		reviewCounts,
		reviewState,
		type ReviewFilter
	} from '#lib/client/integrity';
	import type { DocumentPage, EvalDocument, IntegritySummary, ReviewedFinding } from '#lib/types';
	import { isolate } from '#lib/client/bidi';
	import FindingsPanel from './FindingsPanel.svelte';
	import TextPages from './TextPages.svelte';
	import { findingAnnotations, findingItems, validBox, type FindingItem } from './finding-items';

	let {
		open = $bindable(false),
		doc,
		fileId = undefined,
		page = null,
		quote = null,
		review = false,
		finding = null,
		seq = 0,
		onreviewed = undefined,
		onregrade = undefined,
		regradeBlock = undefined,
		regrading = false
	}: {
		open?: boolean;
		/** The submission to show (pass the live copy, so review counts stay current). */
		doc: EvalDocument | null | undefined;
		/** File to open (defaults to the first file). */
		fileId?: string;
		/** 1-based page to open at (within that file). */
		page?: number | null;
		/** Quote to highlight (on the opening file). */
		quote?: string | null;
		/** Open the integrity findings panel (review mode). */
		review?: boolean;
		/** Finding to open on (fingerprint or id, see `findingKey`); implies `review`. */
		finding?: string | null;
		/** Change to re-apply fileId/page/quote/finding while the viewer is already open. */
		seq?: number;
		/** Called with the submission's new integrity summary after a finding review. */
		onreviewed?: (docId: string, summary: IntegritySummary) => void;
		/** Grades the submission's stale cells (offered once accepting changed the judge text). */
		onregrade?: (docId: string) => void;
		/** Why grading the submission is unavailable. */
		regradeBlock?: string;
		regrading?: boolean;
	} = $props();

	const files = $derived(filesOf(doc));
	let curFileId = $state<string | undefined>();
	let curPage = $state(1);
	let pageCount = $state(0);
	let mode = $state<'page' | 'fit-width'>('page');
	/** The cited quote: the file it is on and the jump applied there. */
	let citation = $state.raw<{ fileId: string; page: number | null; target: PdfTarget } | null>(
		null
	);
	/** Where the cited quote was found. */
	let cited = $state<{ result: PdfGoToResult; page: number } | null>(null);

	const file = $derived(files.find((f) => f.id === curFileId) ?? files[0]);
	const isPdf = $derived(file?.kind !== 'docx');
	/** Only the submission's identity re-initializes the viewer (live updates of `doc` don't). */
	const docId = $derived(doc?.id);
	const approx = $derived(approxPages(file));

	// ---- (re)initialize when opened or re-targeted ----
	$effect.pre(() => {
		void seq;
		void docId;
		if (!open) return;
		const fid = fileId;
		const pg = page;
		const q = quote?.trim() || null;
		const fk = finding;
		const rv = review || !!fk;
		untrack(() => {
			if (!doc) return;
			const fs = filesOf(doc);
			curFileId = fid && fs.some((f) => f.id === fid) ? fid : fs[0]?.id;
			curPage = Math.max(1, pg ?? 1);
			reviewMode = rv;
			panelOpen = rv || panelPref;
			pendingFinding = rv ? (fk ? { key: fk } : { first: true }) : null;
			current = null;
			selectedAnn = null;
			nav = null;
			filter = 'open';
			citation =
				q && curFileId
					? {
							fileId: curFileId,
							page: pg ?? null,
							target: pg ? { page: pg, quote: q } : { quote: q }
						}
					: null;
			cited = null;
			mode = 'page';
		});
	});

	/** The citation's jump, on the cited file only (a stable object: the viewer applies it once). */
	const citeTarget = $derived(citation && citation.fileId === file?.id ? citation.target : null);

	function onTarget(result: PdfGoToResult, t: PdfTarget) {
		if (t !== citation?.target) return;
		void tick().then(() => (cited = { result, page: curPage }));
	}

	// ---- Word files: extracted text per page ----
	let textPages = $state.raw<DocumentPage[] | null>(null);
	let textFor = $state<string | null>(null);
	let textStatus = $state<'idle' | 'loading' | 'ready' | 'error'>('idle');
	let textError = $state<string | null>(null);
	let retry = $state(0);
	const fileKind = $derived(file?.kind);

	$effect(() => {
		if (!open || !docId || fileKind !== 'docx') return;
		void retry;
		const id = docId;
		if (untrack(() => textFor === id && textPages)) return;
		let cancelled = false;
		textStatus = 'loading';
		textError = null;
		api
			.documentPages(id)
			.then((pages) => {
				if (cancelled) return;
				textPages = pages;
				textFor = id;
				textStatus = 'ready';
			})
			.catch((e: unknown) => {
				if (cancelled) return;
				textStatus = 'error';
				textError = errorMessage(e);
			});
		return () => {
			cancelled = true;
		};
	});
	$effect(() => {
		if (open) return;
		untrack(() => {
			textPages = null;
			textFor = null;
			textStatus = 'idle';
		});
	});

	const filePages = $derived(
		(textPages ?? []).filter((p) => p.fileId === file?.id).toSorted((a, b) => a.page - b.page)
	);

	// ---- the viewer on screen (PDF or text): the review panel drives it through goTo ----
	let pdfViewer = $state<ReturnType<typeof PdfViewer>>();
	let textViewer = $state<ReturnType<typeof TextPages>>();
	const viewerRef = $derived<ReviewViewer | undefined>(isPdf ? pdfViewer : textViewer);
	let rootEl = $state<HTMLElement>();
	let docEl = $state<HTMLElement>();

	function selectFile(id: string) {
		if (id === curFileId) return;
		current = null;
		curFileId = id;
		curPage = id === citation?.fileId && citation.page ? citation.page : 1;
	}

	// On open, focus the page area (keys turn pages right away; no tooltip pops up on the close button).
	$effect(() => {
		void seq;
		void curFileId;
		const el = docEl;
		if (!open || !el) return;
		const t = setTimeout(
			() => el.querySelector<HTMLElement>('.stage')?.focus({ preventScroll: true }),
			60
		);
		return () => clearTimeout(t);
	});

	// ---- integrity findings (review mode) ----
	// Same review state and actions as the Integrity tab; the summary goes back through `onreviewed`.
	const reviews = new FindingReviews({
		doc: () => doc,
		onreviewed: (id, summary) => onreviewed?.(id, summary)
	});
	$effect(() => {
		if (!open) return;
		return reviews.watch();
	});

	/** Opened for review: the panel shows even when there is nothing to review. */
	let reviewMode = $state(false);
	let panelOpen = $state(false);
	let filter = $state<ReviewFilter>('open');
	/** The selected finding (its item id, `findingKey`). */
	let current = $state<string | null>(null);
	/** The selected overlay (same id), shared by the viewer and the panel. */
	let selectedAnn = $state<string | null>(null);
	/** Finding to select once the findings are loaded (a given one, or the first). */
	let pendingFinding = $state<{ key: string } | { first: true } | null>(null);
	/** How the last move to a finding went (found / partial / missing on its page). */
	let nav = $state<{ id: string; result: PdfGoToResult } | null>(null);
	// Typed structurally: typed lint can't resolve a local component's exports.
	let panel = $state<{ step(dir: 1 | -1): void; actionKey(e: KeyboardEvent): boolean }>();

	const allFindings = $derived(reviews.findings ?? []);
	const showPanel = $derived(panelOpen && (reviewMode || allFindings.length > 0));
	const fileFindings = $derived(
		findingsInPageOrder(allFindings.filter((f) => f.fileId === file?.id))
	);
	/** Overlays of the findings under the filter (PDFs only). */
	const annotations = $derived(
		isPdf ? findingAnnotations(filterFindings(fileFindings, filter)) : null
	);
	const items = $derived(findingItems(fileFindings, annotations));
	const selectedItem = $derived(items.find((it) => it.id === current) ?? null);
	const openTotal = $derived(reviewCounts(allFindings).open);
	const otherFiles = $derived(
		files
			.filter((f) => f.id !== file?.id && f.status === 'ready')
			.map((f) => ({ id: f.id, name: f.filename, count: navListFor(f.id).length }))
			.filter((o) => o.count > 0)
	);

	function navListFor(fid: string) {
		return findingsInPageOrder(
			filterFindings(
				allFindings.filter((x) => x.fileId === fid),
				filter
			)
		);
	}

	function togglePanel() {
		panelOpen = !showPanel;
		panelPref = panelOpen;
	}

	/** Selects a finding (switching to its file); the review panel moves the viewer there. */
	function selectFinding(f: ReviewedFinding) {
		if (f.fileId !== curFileId && files.some((x) => x.id === f.fileId)) {
			curFileId = f.fileId;
			curPage = f.page ?? 1;
		}
		current = findingKey(f);
	}

	// Select the requested finding (or the first one under the filter) once the findings are loaded.
	$effect(() => {
		const want = pendingFinding;
		const list = reviews.findings;
		if (!want || !open || !list) return;
		untrack(() => {
			pendingFinding = null;
			let f: ReviewedFinding | undefined;
			if ('key' in want) {
				f = list.find((x) => findingKey(x) === want.key || x.id === want.key);
				if (f && reviewState(f) !== filter) filter = 'all';
			} else {
				const rank = new Map(files.map((x, i) => [x.id, i]));
				const ordered = findingsInPageOrder(filterFindings(list, filter)).toSorted(
					(a, b) => (rank.get(a.fileId) ?? 1e9) - (rank.get(b.fileId) ?? 1e9)
				);
				f = ordered.find((x) => x.fileId === curFileId) ?? ordered[0];
			}
			if (f) selectFinding(f);
		});
	});

	const itemTarget = (it: FindingItem): PdfTarget | null =>
		it.annotation
			? { annotation: it.annotation }
			: (it.target ?? (it.page ? { page: it.page } : null));

	function onnavigate(it: FindingItem, result: PdfGoToResult) {
		nav = { id: it.id, result };
		// An outline entirely off the page isn't shown, and truss-pdf then stays where it is: show the page.
		if (result === 'missing' && it.page) void viewerRef?.goTo({ page: it.page });
	}

	function revisit(it: FindingItem) {
		const t = itemTarget(it);
		if (t) void viewerRef?.goTo(t).then((r) => (nav = { id: it.id, result: r }));
	}

	/** Where the selected finding is shown (or why it can't be outlined). */
	function locNote(f: ReviewedFinding): { text: string; tone?: 'muted' | 'warning' } | null {
		if (f.page === null) return { text: 'Applies to the whole file, not to a place on a page.' };
		if (f.fileId !== curFileId || f.page !== curPage)
			return { text: `On ${approx ? 'page ~' : 'page '}${f.page}.` };
		const r = nav && nav.id === findingKey(f) ? nav.result : null;
		if (!isPdf || !validBox(f.bbox))
			return {
				text:
					r === 'found' || r === 'partial'
						? 'Location on page unknown; the excerpt is highlighted in the page text.'
						: 'Location on page unknown.'
			};
		if (r === 'missing')
			return {
				text: 'This text is placed outside the visible page area, so it cannot be outlined.',
				tone: 'warning'
			};
		if (r === 'partial')
			return {
				text: 'Outlined on the page; part of it lies outside the visible page area.',
				tone: 'warning'
			};
		return r === 'found' ? { text: 'Outlined on the page.' } : null;
	}

	function whereFinding(f: ReviewedFinding): string {
		const fl = files.find((x) => x.id === f.fileId);
		const p =
			f.page === null
				? 'Document-level'
				: `${fl?.pageBasis === 'estimated' ? 'p. ~' : 'p. '}${f.page}`;
		return files.length > 1 ? `${fl?.filename ?? 'Unknown file'} · ${p}` : p;
	}

	const pageLabel = (n: number) => `${approx ? 'Page ~' : 'Page '}${n}`;

	// ---- keys ----
	/** Typing into a field or a list/menu with type-ahead: letter shortcuts stay off. */
	function typingTarget(t: Element | null) {
		if (!(t instanceof HTMLElement)) return false;
		if (t.isContentEditable || t.closest('input, textarea, select')) return true;
		return !!t.closest(
			'[role="listbox"], [role="combobox"], [role="option"], [role="menu"], [role="menuitem"]'
		);
	}

	const NEXT = ['j', 'n', ']'];
	const PREV = ['k', 'p', '['];

	/**
	 * Keys anywhere in the viewer: j/n/] next finding, k/p/[ previous, a/d/o/e and Shift+A/D review the
	 * selected one (review panel shown); page keys pressed outside the page area (e.g. in the panel) turn
	 * pages too. Nothing while typing or while another dialog (a confirmation) has the keyboard.
	 */
	function onKey(e: KeyboardEvent) {
		if (!open || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
		const host = rootEl?.closest('dialog');
		const t = e.target instanceof Element ? e.target : null;
		if (!host || (t && t !== document.body && t.closest('dialog') !== host)) return;
		if (typingTarget(t)) return;
		if (showPanel && panel) {
			const dir = NEXT.includes(e.key) ? 1 : PREV.includes(e.key) ? -1 : 0;
			if (dir) {
				e.preventDefault();
				panel.step(dir);
				return;
			}
			if (panel.actionKey(e)) {
				e.preventDefault();
				return;
			}
		}
		if (t && docEl?.contains(t)) return; // the page area handles its own keys
		const last = Math.max(1, pageCount);
		const turns = !(isPdf && mode === 'fit-width');
		const to: Record<string, number> = {
			ArrowRight: curPage + 1,
			PageDown: curPage + 1,
			ArrowLeft: curPage - 1,
			PageUp: curPage - 1,
			Home: 1,
			End: last,
			...(turns ? { ArrowDown: curPage + 1, ArrowUp: curPage - 1 } : {})
		};
		if (!(e.key in to)) return;
		e.preventDefault();
		curPage = Math.min(Math.max(1, to[e.key]), last);
	}

	// ---- labels & links ----
	const title = $derived(isolate(file?.filename ?? doc?.filename ?? 'Document'));
	const fileOptions = $derived(
		files.map((f) => ({
			value: f.id,
			label: isolate(f.filename),
			description: `${kindLabel(f)} · ${approxPages(f) ? '~' : ''}${f.pageCount} page${f.pageCount === 1 ? '' : 's'}`
		}))
	);
	const newTabHref = $derived(
		doc && file
			? file.kind === 'docx'
				? textViewerHref(doc, file.id, curPage)
				: api.documentFilePageUrl(doc.id, file.id, curPage)
			: undefined
	);
	const pdfUrl = $derived(docId && file ? api.documentFilePageUrl(docId, file.id) : null);
	/** The cited page, when the reader is elsewhere (or the quote was found on another page). */
	const citedPage = $derived(
		citation && citation.fileId === file?.id && citation.page ? citation.page : null
	);
</script>

<svelte:window onkeydown={onKey} />

{#snippet tools()}
	<div class="tools">
		{#if files.length > 1 && file}
			<Select
				size="sm"
				aria-label="File"
				options={fileOptions}
				value={file.id}
				searchable={files.length > 8}
				onchange={(v) => selectFile(v)}
				fieldClass="filesel"
			/>
		{/if}
		{#if file}
			<Tag size="sm" variant="outlined" intent={file.kind === 'docx' ? 'primary' : 'neutral'}>
				{kindLabel(file)}
			</Tag>
		{/if}
		{#if showPanel && selectedItem && selectedItem.page !== null && selectedItem.page !== curPage}
			<Button size="sm" variant="minimal" icon="arrow-left" onclick={() => revisit(selectedItem)}>
				Selected finding on p. {approx ? '~' : ''}{selectedItem.page}
			</Button>
		{/if}
		{#if citedPage !== null && cited && cited.result !== 'missing' && cited.page !== citedPage && curPage === cited.page}
			<Tag size="sm" intent="primary" icon="info">
				Cited p. {citedPage}; found on p. {cited.page}
			</Tag>
		{:else if citedPage !== null && cited && curPage !== (cited.result === 'missing' ? citedPage : cited.page)}
			<Button
				size="sm"
				variant="minimal"
				icon="arrow-left"
				onclick={() => citation && viewerRef?.goTo(citation.target)}
			>
				Cited page {citedPage}
			</Button>
		{/if}
		<span class="grow"></span>
		{#if allFindings.length || reviewMode}
			<Button
				size="sm"
				variant={showPanel ? 'tonal' : 'minimal'}
				icon="shield"
				pressed={showPanel}
				count={openTotal || undefined}
				collapseLabelBelow={900}
				tooltip={showPanel
					? 'Hide the integrity findings'
					: 'Show the integrity findings: hidden text and other flagged content'}
				onclick={togglePanel}
			>
				Findings
			</Button>
		{/if}
		{#if newTabHref}
			<Button
				size="sm"
				variant="minimal"
				icon="external-link"
				href={newTabHref}
				target="_blank"
				rel="noopener"
				collapseLabelBelow={900}
				title={file?.kind === 'docx'
					? 'Show the extracted text in a new tab'
					: 'Open in the browser’s PDF viewer in a new tab'}
			>
				Open in new tab
			</Button>
		{/if}
		{#if doc && file}
			<Button
				size="sm"
				variant="minimal"
				icon="download"
				href={api.documentFilePageUrl(doc.id, file.id)}
				download={file.filename}
				collapseLabelBelow={900}
			>
				Download
			</Button>
		{/if}
	</div>
{/snippet}

<Dialog bind:open {title} size="full" class="ev-viewer">
	<div class="viewer" bind:this={rootEl}>
		{#if open && file}
			<div class="main" class:with-panel={showPanel}>
				<div class="doc" bind:this={docEl}>
					{#if isPdf}
						{#key `${seq}:${file.id}`}
							<PdfViewer
								bind:this={pdfViewer}
								src={pdfUrl}
								title={file.filename}
								bind:page={curPage}
								bind:pageCount
								bind:mode
								bind:selected={selectedAnn}
								annotations={showPanel ? (annotations ?? []) : []}
								target={citeTarget}
								ontarget={onTarget}
								actions={tools}
								height="100%"
								class="ev-pdf"
							/>
						{/key}
					{:else if textStatus === 'error'}
						<div class="center">
							<EmptyState
								intent="danger"
								icon="error"
								title="Couldn't load this file's text"
								description={textError ?? 'Unknown error'}
							>
								{#snippet actions()}
									<Button icon="refresh" onclick={() => retry++}>Retry</Button>
								{/snippet}
							</EmptyState>
						</div>
					{:else if textStatus === 'ready'}
						{#key `${seq}:${file.id}`}
							<TextPages
								bind:this={textViewer}
								{file}
								pages={filePages}
								bind:page={curPage}
								bind:pageCount
								target={citeTarget}
								ontarget={onTarget}
								actions={tools}
							/>
						{/key}
					{:else}
						<div class="center"><Spinner label="Loading text" /></div>
					{/if}
				</div>
				{#if showPanel}
					<FindingsPanel
						bind:this={panel}
						{reviews}
						{items}
						bind:filter
						bind:current
						bind:selected={selectedAnn}
						viewer={viewerRef}
						page={curPage}
						textOnly={!isPdf}
						{otherFiles}
						{pageLabel}
						where={whereFinding}
						{locNote}
						{onnavigate}
						onfile={(id: string) => {
							const first = navListFor(id)[0];
							if (first) selectFinding(first);
							else selectFile(id);
						}}
						onclose={togglePanel}
						onregrade={onregrade && docId ? () => onregrade(docId) : undefined}
						{regradeBlock}
						{regrading}
					/>
				{/if}
			</div>
			<!-- Toasts (e.g. Undo after a review) above this modal dialog; the page's own toaster is behind it. -->
			<Toaster />
		{/if}
	</div>
</Dialog>

<style>
	/* The dialog: as large as the window allows; edge to edge on phones. */
	:global(dialog.tr-dialog.ev-viewer[data-size='full']) {
		--tr-max-h: calc(100dvh - 24px);
		width: calc(100vw - 24px);
		height: calc(100dvh - 24px);
		max-height: calc(100dvh - 24px);
	}
	:global(dialog.tr-dialog.ev-viewer .body) {
		padding: 0;
		overflow: hidden;
		display: flex;
		flex-direction: column;
	}
	@media (max-width: 600px) {
		:global(dialog.tr-dialog.ev-viewer[data-size='full']) {
			--tr-max-h: 100dvh;
			inset: 0;
			width: 100vw;
			height: 100dvh;
			max-height: 100dvh;
			border-radius: 0;
			border: 0;
		}
	}
	.viewer {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
	}
	.tools {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-1) var(--tr-space-2);
		min-width: 0;
	}
	.tools :global(.filesel) {
		min-width: 10rem;
		max-width: 22rem;
	}
	.grow {
		flex: 1;
	}
	/* Page area, with the findings panel beside it (below it on narrow screens). */
	.main {
		flex: 1;
		min-height: 0;
		display: flex;
	}
	.doc {
		flex: 1;
		min-width: 0;
		min-height: 0;
		display: flex;
		flex-direction: column;
	}
	.doc :global(.tr-pdf.ev-pdf) {
		flex: 1;
		border: 0;
		border-radius: 0;
	}
	/* The viewer's toolbar: our tools take the rest of the row. */
	.doc :global(.tr-pdf.ev-pdf .bar > .end) {
		flex: 1;
	}
	.center {
		margin: auto;
	}
	.main.with-panel > :global(.panel) {
		flex: none;
		width: min(26rem, 40%);
	}
	@media (max-width: 900px) {
		.main.with-panel {
			flex-direction: column;
		}
		.main.with-panel > :global(.panel) {
			width: auto;
			max-height: 45%;
			border-left: 0;
			border-top: 1px solid var(--tr-outline-variant);
		}
	}
</style>
