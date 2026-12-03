<!--
	In-app document viewer: one page at a time, scaled to fit, turned by whole pages (buttons, keys,
	wheel/trackpad, swipe). PDFs are rendered with pdf.js (canvas + selectable text layer); Word files
	show their extracted text per page. A cited quote is highlighted on the page.
-->
<script lang="ts">
	import {
		Button,
		Dialog,
		EmptyState,
		SegmentedControl,
		Select,
		Spinner,
		Tag,
		Text
	} from '@ruckc/truss-ui';
	import { tick, untrack } from 'svelte';
	import type { TextLayer } from 'pdfjs-dist';
	import { api, errorMessage } from '#lib/client/api';
	import {
		approxPages,
		filesOf,
		kindLabel,
		pageHeading,
		textViewerHref
	} from '#lib/client/documents';
	import { loadPdfJs, openPdf } from '#lib/client/pdfjs';
	import { findQuote, rangesBySegment, splitHighlighted } from '#lib/client/quote-match';
	import type { DocumentPage, EvalDocument } from '#lib/types';
	import type { PdfBox } from '#lib/client/viewer.svelte';
	import { isolate } from '#lib/client/bidi';
	import { PdfPages, type PageSize } from './pdf-pages';
	import { SwipePager, WheelPager, type Step } from './paging';

	let {
		open = $bindable(false),
		doc,
		fileId = undefined,
		page = null,
		quote = null,
		bbox = null,
		bboxLabel = null,
		seq = 0
	}: {
		/** Area to outline on the opening page (PDF user space). */
		bbox?: PdfBox | null;
		/** Label shown with the outlined area. */
		bboxLabel?: string | null;
		open?: boolean;
		/** The submission to show. */
		doc: EvalDocument | null | undefined;
		/** File to open (defaults to the first file). */
		fileId?: string;
		/** 1-based page to open at (within that file). */
		page?: number | null;
		/** Quote to highlight (on the opening file). */
		quote?: string | null;
		/** Change to re-apply fileId/page/quote while the viewer is already open. */
		seq?: number;
	} = $props();

	type Mode = 'page' | 'width';
	type HlStatus = 'found' | 'partial' | 'missing';

	const PAD = 12; // px around the page inside the stage

	const files = $derived(filesOf(doc));
	let curFileId = $state<string | undefined>();
	let curPage = $state(1);
	// Text of the page-number box; follows the current page, editable until committed.
	let pageInput = $derived(String(curPage));
	let mode = $state<Mode>('page');
	/** The cited place: the quote is highlighted on this file; its page is where we started. */
	let quoteFileId = $state<string | null>(null);
	let quotePage = $state<number | null>(null);
	let activeQuote = $state<string | null>(null);
	/** Outlined area: on this file + page only. */
	let boxTarget = $state<{
		fileId: string;
		page: number;
		box: PdfBox;
		label: string | null;
	} | null>(null);

	const file = $derived(files.find((f) => f.id === curFileId) ?? files[0]);
	const isPdf = $derived(file?.kind !== 'docx');

	// ---- (re)initialize when opened or re-targeted ----
	$effect(() => {
		void seq;
		if (!open || !doc) return;
		const fid = fileId;
		const pg = page;
		const q = quote?.trim() || null;
		const bx = bbox;
		const bl = bboxLabel;
		untrack(() => {
			const fs = filesOf(doc);
			curFileId = fid && fs.some((f) => f.id === fid) ? fid : fs[0]?.id;
			curPage = Math.max(1, pg ?? 1);
			boxTarget =
				bx && curFileId && pg && [bx.x, bx.y, bx.width, bx.height].every(Number.isFinite)
					? { fileId: curFileId, page: pg, box: bx, label: bl ?? null }
					: null;
			boxRect = null;
			activeQuote = q;
			quoteFileId = q ? (curFileId ?? null) : null;
			quotePage = q ? (pg ?? null) : null;
			elsewhere = null;
			searchedKey = '';
			mode = 'page';
			pager.reset();
		});
	});

	// ---- PDF documents (one per file, kept while the dialog is open) ----
	// Not reactive on purpose (plain cache of open documents, never read by the template).
	// eslint-disable-next-line svelte/prefer-svelte-reactivity
	const pdfCache = new Map<string, PdfPages>();
	let pdfPages = $state.raw<PdfPages | null>(null);
	let pdfStatus = $state<'idle' | 'loading' | 'ready' | 'error'>('idle');
	let pdfError = $state<string | null>(null);
	let retry = $state(0);

	$effect(() => {
		if (!open || !doc || !file || file.kind === 'docx') return;
		const fid = file.id;
		const url = api.documentFilePageUrl(doc.id, fid);
		void retry;
		const cached = pdfCache.get(fid);
		if (cached) {
			pdfPages = cached;
			pdfStatus = 'ready';
			return;
		}
		let cancelled = false;
		pdfPages = null;
		pdfStatus = 'loading';
		pdfError = null;
		openPdf(url)
			.then(async (task) => {
				const pdf = await task.promise;
				const p = new PdfPages(task, pdf, fid);
				if (cancelled || !open) {
					p.destroy();
					return;
				}
				pdfCache.set(fid, p);
				pdfPages = p;
				pdfStatus = 'ready';
			})
			.catch((e: unknown) => {
				if (cancelled) return;
				pdfStatus = 'error';
				pdfError = errorMessage(e);
			});
		return () => {
			cancelled = true;
		};
	});

	function cleanup() {
		for (const p of pdfCache.values()) p.destroy();
		pdfCache.clear();
		pdfPages = null;
		pdfStatus = 'idle';
		textPages = null;
		textFor = null;
	}
	$effect(() => {
		if (!open) untrack(cleanup);
	});
	$effect(() => () => cleanup());

	// ---- Word files: extracted text per page ----
	let textPages = $state.raw<DocumentPage[] | null>(null);
	let textFor = $state<string | null>(null);
	let textStatus = $state<'idle' | 'loading' | 'ready' | 'error'>('idle');
	let textError = $state<string | null>(null);

	$effect(() => {
		if (!open || !doc || file?.kind !== 'docx') return;
		void retry;
		const id = doc.id;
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

	const filePages = $derived(
		(textPages ?? []).filter((p) => p.fileId === file?.id).toSorted((a, b) => a.page - b.page)
	);

	// ---- page count & navigation ----
	const total = $derived(
		isPdf
			? pdfPages && pdfPages.fileId === file?.id
				? pdfPages.numPages
				: (file?.pageCount ?? 0)
			: Math.max(filePages.at(-1)?.page ?? 0, file?.pageCount ?? 0)
	);

	// Clamp once the real page count is known.
	$effect(() => {
		if (total > 0 && curPage > total) curPage = total;
	});

	let stageEl = $state<HTMLDivElement>();
	/** Where to put the scroll position after a page turn (scrollable pages only). */
	let enterAt: 'top' | 'bottom' = 'top';

	function go(n: number, from: 'top' | 'bottom' = 'top') {
		const t = total || 1;
		const next = Math.min(Math.max(1, Math.round(n)), t);
		if (next === curPage) return;
		enterAt = from;
		curPage = next;
	}
	const step = (dir: Step, fromEdge = false) =>
		go(curPage + dir, fromEdge && dir < 0 ? 'bottom' : 'top');

	// Reset the scroll position of a page taller than the viewport when the page changes.
	$effect(() => {
		void curPage;
		void curFileId;
		const el = stageEl;
		if (!el) return;
		void tick().then(() => {
			el.scrollTop = enterAt === 'bottom' ? el.scrollHeight : 0;
			enterAt = 'top';
		});
	});

	function commitPageInput() {
		const n = Number.parseInt(pageInput, 10);
		if (Number.isFinite(n)) go(n);
		pageInput = String(curPage);
	}

	function selectFile(id: string) {
		if (id === curFileId) return;
		curFileId = id;
		curPage =
			id === quoteFileId && quotePage ? quotePage : id === boxTarget?.fileId ? boxTarget.page : 1;
		pager.reset();
	}

	// On open, focus the page area (keys turn pages right away; no tooltip pops up on the close button).
	$effect(() => {
		void seq;
		const el = stageEl;
		if (!open || !el) return;
		const t = setTimeout(() => el.focus({ preventScroll: true }), 30);
		return () => clearTimeout(t);
	});

	const pager = new WheelPager((dir) => step(dir, true));
	const swiper = new SwipePager((dir) => step(dir));

	$effect(() => {
		const el = stageEl;
		if (!el) return;
		const onWheel = (e: WheelEvent) => pager.handle(e, el);
		el.addEventListener('wheel', onWheel, { passive: false });
		return () => el.removeEventListener('wheel', onWheel);
	});

	function editableTarget(t: EventTarget | null) {
		if (!(t instanceof HTMLElement)) return false;
		if (t.isContentEditable) return true;
		if (t.closest('input, textarea, select')) return true;
		return !!t.closest(
			'[role="listbox"], [role="combobox"], [role="option"], [role="menu"], [role="menuitem"], [role="radiogroup"], [role="radio"]'
		);
	}

	function onKey(e: KeyboardEvent) {
		if (!open || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
		if (editableTarget(e.target)) return;
		const scrolls = !!stageEl && stageEl.scrollHeight > stageEl.clientHeight + 1;
		switch (e.key) {
			case 'ArrowRight':
			case 'PageDown':
				step(1);
				break;
			case 'ArrowLeft':
			case 'PageUp':
				step(-1);
				break;
			case 'ArrowDown':
				if (scrolls) return;
				step(1);
				break;
			case 'ArrowUp':
				if (scrolls) return;
				step(-1);
				break;
			case 'Home':
				go(1);
				break;
			case 'End':
				go(total);
				break;
			default:
				return;
		}
		e.preventDefault();
	}

	// ---- stage size → fit scale ----
	let stageW = $state(0);
	let stageH = $state(0);
	/** Debounced copy of the stage size (and pixel ratio) that the canvas is rendered for. */
	let renderBox = $state({ w: 0, h: 0, dpr: 1 });
	let resizeTimer: ReturnType<typeof setTimeout> | undefined;

	$effect(() => {
		const el = stageEl;
		if (!el) return;
		const measure = () => {
			stageW = el.clientWidth;
			stageH = el.clientHeight;
		};
		const commit = () =>
			(renderBox = { w: el.clientWidth, h: el.clientHeight, dpr: window.devicePixelRatio || 1 });
		measure();
		commit();
		const ro = new ResizeObserver(() => {
			measure();
			clearTimeout(resizeTimer);
			// First measurement (e.g. the dialog just opened) renders right away.
			if (!renderBox.w) commit();
			else resizeTimer = setTimeout(commit, 150);
		});
		ro.observe(el);
		return () => {
			ro.disconnect();
			clearTimeout(resizeTimer);
		};
	});

	function fitScale(d: PageSize, w: number, h: number, m: Mode) {
		const aw = Math.max(40, w - 2 * PAD);
		const ah = Math.max(40, h - 2 * PAD);
		return m === 'page' ? Math.min(aw / d.w, ah / d.h) : aw / d.w;
	}

	// ---- PDF page: size, canvas, text layer ----
	let dims = $state<PageSize | null>(null);
	let dimsKey = $state('');
	let canvasHost = $state<HTMLDivElement>();
	let textLayerEl = $state<HTMLDivElement>();
	let rendering = $state(false);
	let renderError = $state<string | null>(null);

	$effect(() => {
		const p = pdfPages;
		const n = curPage;
		if (!p || p.fileId !== curFileId || n > p.numPages) return;
		let stale = false;
		p.size(n).then(
			(d) => {
				if (stale) return;
				dims = d;
				dimsKey = `${p.fileId}:${n}`;
			},
			(e: unknown) => {
				if (!stale) renderError = errorMessage(e);
			}
		);
		return () => {
			stale = true;
		};
	});

	const pageReady = $derived(!!pdfPages && dimsKey === `${pdfPages.fileId}:${curPage}`);
	const cssScale = $derived(dims && stageW && stageH ? fitScale(dims, stageW, stageH, mode) : 0);
	const pageBox = $derived(
		dims && cssScale ? { w: dims.w * cssScale, h: dims.h * cssScale } : { w: 0, h: 0 }
	);
	const renderScale = $derived(
		dims && renderBox.w
			? Math.round(fitScale(dims, renderBox.w, renderBox.h, mode) * renderBox.dpr * 1000) / 1000
			: 0
	);

	// Canvas: rendered at the debounced size × devicePixelRatio; neighbours are rendered ahead.
	$effect(() => {
		const p = pdfPages;
		const n = curPage;
		const s = renderScale;
		const host = canvasHost;
		const box = renderBox;
		const m = mode;
		if (!p || !host || !s || !pageReady) return;
		let stale = false;
		renderError = null;
		const pending = p.canvas(n, s);
		let shown = false;
		pending.then(
			(c) => {
				if (stale) return;
				shown = true;
				rendering = false;
				host.replaceChildren(c);
				for (const k of [n + 1, n - 1]) {
					if (k < 1 || k > p.numPages) continue;
					p.size(k)
						.then((d) => {
							const ks = Math.round(fitScale(d, box.w, box.h, m) * box.dpr * 1000) / 1000;
							if (!stale) return p.canvas(k, ks);
						})
						.catch(() => {});
				}
			},
			(e: unknown) => {
				if (stale) return;
				rendering = false;
				renderError = errorMessage(e);
			}
		);
		// Only show "rendering" (and blank the old page) when the render isn't immediate.
		const t = setTimeout(() => {
			if (!shown && !stale) {
				rendering = true;
				if (host.dataset.page !== String(n)) host.replaceChildren();
			}
		}, 60);
		host.dataset.page = String(n);
		return () => {
			stale = true;
			clearTimeout(t);
		};
	});

	// Text layer + quote highlight (rebuilt per page; it scales with --total-scale-factor on resize).
	let pdfHl = $state<{ key: string; status: HlStatus } | null>(null);
	const hasScale = $derived(cssScale > 0);

	$effect(() => {
		const p = pdfPages;
		const n = curPage;
		const el = textLayerEl;
		if (!p || !el || !pageReady || !hasScale) return;
		const q = curFileId === quoteFileId ? activeQuote : null;
		let stale = false;
		let layer: TextLayer | null = null;
		el.replaceChildren();
		pdfHl = null;
		Promise.all([loadPdfJs(), p.page(n), p.text(n)])
			.then(async ([pdfjs, pg, tc]) => {
				if (stale) return;
				const tl = new pdfjs.TextLayer({
					textContentSource: tc,
					container: el,
					viewport: pg.getViewport({ scale: untrack(() => cssScale) })
				});
				layer = tl;
				await tl.render();
				if (stale || !q) return;
				const m = findQuote(tl.textContentItemsStr, q);
				if (m) {
					for (const [seg, ranges] of rangesBySegment(m)) {
						const div = tl.textDivs[seg];
						if (div) markRanges(div, ranges);
					}
				}
				pdfHl = {
					key: `${p.fileId}:${n}`,
					status: m ? (m.exact ? 'found' : 'partial') : 'missing'
				};
				revealMark();
				if ((!m || !m.exact) && n === quotePage) void searchElsewhere(q);
			})
			.catch(() => {
				// A failed text layer only loses selection/highlighting; the page image still shows.
			});
		return () => {
			stale = true;
			layer?.cancel();
		};
	});

	// Outlined area (e.g. an integrity finding): PDF user space → fractions of the page box, so the
	// overlay scales with the page. convertToViewportPoint applies the view box origin and rotation.
	let boxRect = $state<{ key: string; l: number; t: number; w: number; h: number } | null>(null);
	$effect(() => {
		const p = pdfPages;
		const n = curPage;
		const bt = boxTarget;
		if (!p || !bt || p.fileId !== bt.fileId || n !== bt.page || !pageReady) return;
		let stale = false;
		p.page(n)
			.then((pg) => {
				if (stale) return;
				const vp = pg.getViewport({ scale: 1 });
				const { x, y, width, height } = bt.box;
				const [x1, y1] = vp.convertToViewportPoint(x, y) as [number, number];
				const [x2, y2] = vp.convertToViewportPoint(x + width, y + height) as [number, number];
				const pad = 2; // keep a thin box visible
				const l = Math.min(x1, x2) - pad;
				const t = Math.min(y1, y2) - pad;
				boxRect = {
					key: `${p.fileId}:${n}`,
					l: l / vp.width,
					t: t / vp.height,
					w: (Math.abs(x2 - x1) + 2 * pad) / vp.width,
					h: (Math.abs(y2 - y1) + 2 * pad) / vp.height
				};
				revealBox();
			})
			.catch(() => {});
		return () => {
			stale = true;
		};
	});
	const shownBox = $derived(
		boxRect && boxTarget && boxRect.key === `${curFileId}:${curPage}` ? boxRect : null
	);
	/** Whether the box is (at least partly) on the page; off-page text gets a note instead. */
	const boxOffPage = $derived(
		!!shownBox &&
			(shownBox.l + shownBox.w <= 0 ||
				shownBox.t + shownBox.h <= 0 ||
				shownBox.l >= 1 ||
				shownBox.t >= 1)
	);

	function revealBox() {
		void tick().then(() => {
			const el = stageEl;
			const box = el?.querySelector('.ev-box');
			if (!el || !box || el.scrollHeight <= el.clientHeight + 1) return;
			const top = box.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
			el.scrollTop = Math.max(0, top - el.clientHeight / 3);
		});
	}

	function markRanges(div: HTMLElement, ranges: [number, number][]) {
		const text = div.textContent ?? '';
		div.replaceChildren(
			...splitHighlighted(text, ranges).map((part) => {
				if (!part.hl) return document.createTextNode(part.text);
				const mark = document.createElement('mark');
				mark.className = 'ev-hl';
				mark.textContent = part.text;
				return mark;
			})
		);
	}

	/** In a scrollable page, bring the first highlight into view. */
	function revealMark() {
		void tick().then(() => {
			const el = stageEl;
			const mark = el?.querySelector('mark');
			if (!el || !mark || el.scrollHeight <= el.clientHeight + 1) return;
			const top = mark.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
			el.scrollTop = Math.max(0, top - el.clientHeight / 3);
		});
	}

	// ---- quote on another page ----
	let elsewhere = $state<number | null>(null);
	let searchedKey = '';

	async function searchElsewhere(q: string) {
		const fid = quoteFileId;
		const from = quotePage ?? 1;
		const key = `${fid}\u0000${q}`;
		if (!fid || searchedKey === key) return;
		searchedKey = key;
		elsewhere = null;
		const order = (n: number) =>
			Array.from({ length: n }, (_, i) => i + 1)
				.filter((k) => k !== from)
				.sort((a, b) => Math.abs(a - from) - Math.abs(b - from) || a - b);
		const exactOnly = currentHl?.status === 'partial';
		let partial: number | null = null;
		if (file?.kind === 'docx') {
			for (const tp of filePages) {
				if (tp.page === from) continue;
				const m = findQuote([tp.text], q);
				if (m?.exact) return void (elsewhere = tp.page);
				if (m && partial === null) partial = tp.page;
			}
		} else {
			const p = pdfCache.get(fid);
			if (!p) return;
			for (const k of order(p.numPages)) {
				if (searchedKey !== key || !open) return;
				const m = findQuote(await p.strings(k).catch(() => []), q);
				if (m?.exact) return void (elsewhere = k);
				if (m && partial === null) partial = k;
			}
		}
		if (!exactOnly && searchedKey === key) elsewhere = partial;
	}

	// ---- Word page text + highlight ----
	const textPage = $derived(filePages.find((p) => p.page === curPage));
	const docxMatch = $derived(
		!isPdf && textPage && activeQuote && curFileId === quoteFileId
			? findQuote([textPage.text], activeQuote)
			: null
	);
	const docxParts = $derived(
		textPage
			? splitHighlighted(textPage.text, docxMatch ? (rangesBySegment(docxMatch).get(0) ?? []) : [])
			: []
	);
	$effect(() => {
		if (isPdf || !textPage || !activeQuote || curFileId !== quoteFileId) return;
		void docxParts;
		revealMark();
		if ((!docxMatch || !docxMatch.exact) && curPage === quotePage)
			void untrack(() => searchElsewhere(activeQuote!));
	});

	/** Highlight status of the page on screen (null: no quote for this file, or not known yet). */
	const currentHl = $derived.by((): { status: HlStatus } | null => {
		if (!activeQuote || curFileId !== quoteFileId) return null;
		if (!isPdf) {
			if (!textPage) return null;
			return { status: docxMatch ? (docxMatch.exact ? 'found' : 'partial') : 'missing' };
		}
		if (!pdfHl || pdfHl.key !== `${curFileId}:${curPage}`) return null;
		return { status: pdfHl.status };
	});

	// ---- labels & links ----
	const approx = $derived(approxPages(file));
	const announce = $derived(
		total ? `${approx ? 'Page ~' : 'Page '}${curPage} of ${approx ? '~' : ''}${total}` : ''
	);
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
	const downloadHref = $derived(doc && file ? api.documentFilePageUrl(doc.id, file.id) : undefined);

	function retryLoad() {
		if (file) pdfCache.get(file.id)?.destroy();
		if (file) pdfCache.delete(file.id);
		textFor = null;
		textPages = null;
		retry++;
	}

	const loading = $derived(
		isPdf ? pdfStatus === 'loading' || (pdfStatus === 'ready' && !dims) : textStatus === 'loading'
	);
	const failed = $derived(isPdf ? pdfStatus === 'error' : textStatus === 'error');
	const failMessage = $derived((isPdf ? pdfError : textError) ?? 'Unknown error');
</script>

<svelte:window onkeydown={onKey} />

<Dialog bind:open {title} size="full" class="ev-viewer">
	<div class="viewer">
		<div class="bar" role="group" aria-label="Document viewer controls">
			<div class="grp file">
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
				{:else if file}
					<span class="fname" title={isolate(file.filename)}><bdi>{file.filename}</bdi></span>
				{/if}
				{#if file}
					<Tag size="sm" variant="outlined" intent={file.kind === 'docx' ? 'primary' : 'neutral'}>
						{kindLabel(file)}
					</Tag>
				{/if}
			</div>

			<div class="grp nav">
				<Button
					size="sm"
					variant="minimal"
					icon="chevron-left"
					aria-label="Previous page"
					disabled={curPage <= 1}
					onclick={() => step(-1)}
				/>
				<label class="pageno">
					<span class="sr">Page number</span>
					<input
						type="text"
						inputmode="numeric"
						size="3"
						bind:value={pageInput}
						onchange={commitPageInput}
						onkeydown={(e) => {
							if (e.key === 'Enter') commitPageInput();
						}}
						onfocus={(e) => e.currentTarget.select()}
						aria-describedby="ev-total"
					/>
					<span id="ev-total" class="total">/ {approx ? '~' : ''}{total || '…'}</span>
				</label>
				<Button
					size="sm"
					variant="minimal"
					icon="chevron-right"
					aria-label="Next page"
					disabled={!total || curPage >= total}
					onclick={() => step(1)}
				/>
			</div>

			{#if isPdf}
				<SegmentedControl
					size="sm"
					label="Zoom"
					value={mode}
					onchange={(v) => {
						mode = v as Mode;
						pager.reset();
					}}
					options={[
						{ value: 'page', label: 'Fit page', icon: 'minimize' },
						{ value: 'width', label: 'Fit width', icon: 'expand' }
					]}
				/>
			{/if}

			{#if boxTarget && boxTarget.fileId === curFileId}
				<div class="grp quote" aria-live="polite">
					{#if curPage !== boxTarget.page}
						<Button
							size="sm"
							variant="minimal"
							icon="arrow-left"
							onclick={() => go(boxTarget?.page ?? 1)}
						>
							Flagged area on p. {boxTarget.page}
						</Button>
					{:else if boxOffPage}
						<Tag size="sm" intent="danger" icon="warning">
							Flagged text lies outside the visible page
						</Tag>
					{:else if shownBox}
						<Tag size="sm" intent="danger" icon="warning" title={boxTarget.label ?? undefined}>
							Flagged area outlined
						</Tag>
					{/if}
				</div>
			{/if}
			{#if currentHl}
				<div class="grp quote" aria-live="polite">
					{#if currentHl.status === 'found'}
						<Tag size="sm" intent="success" icon="success">Quote highlighted</Tag>
					{:else if currentHl.status === 'partial'}
						<Tag
							size="sm"
							intent="warning"
							icon="info"
							title="The exact quote wasn't found; its longest matching part is highlighted"
						>
							Part of the quote highlighted
						</Tag>
					{:else if curPage === quotePage || quotePage === null}
						<Tag size="sm" intent="warning" icon="warning">Quote not found on this page</Tag>
					{:else}
						<Button
							size="sm"
							variant="minimal"
							icon="arrow-left"
							onclick={() => go(quotePage ?? 1)}
						>
							Cited page {quotePage}
						</Button>
					{/if}
					{#if elsewhere !== null && currentHl.status !== 'found' && curPage !== elsewhere}
						<Button
							size="sm"
							variant="tonal"
							intent="primary"
							rightIcon="arrow-right"
							onclick={() => go(elsewhere ?? 1)}
						>
							Found on p. {approx ? '~' : ''}{elsewhere}
						</Button>
					{/if}
				</div>
			{/if}

			<div class="grp end">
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
				{#if downloadHref && file}
					<Button
						size="sm"
						variant="minimal"
						icon="download"
						href={downloadHref}
						download={file.filename}
						collapseLabelBelow={900}
					>
						Download
					</Button>
				{/if}
			</div>
		</div>

		<div class="sr" aria-live="polite" aria-atomic="true">{announce}</div>

		<!-- Focusable when the page area scrolls (fit width, Word text), so keyboard users can scroll it. -->
		<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
		<div
			class="stage"
			class:scroll={mode === 'width' || !isPdf}
			bind:this={stageEl}
			tabindex={mode === 'width' || !isPdf ? 0 : -1}
			role="region"
			aria-label={announce ? `${title}, ${announce.toLowerCase()}` : title}
			ontouchstart={(e) => swiper.start(e)}
			ontouchend={(e) =>
				swiper.end(e, !(stageEl && stageEl.scrollHeight > stageEl.clientHeight + 1))}
		>
			{#if failed}
				<div class="center">
					<EmptyState
						intent="danger"
						icon="error"
						title={isPdf ? "Couldn't load this PDF" : "Couldn't load this file's text"}
						description={failMessage}
					>
						{#snippet actions()}
							<Button icon="refresh" onclick={retryLoad}>Retry</Button>
							{#if newTabHref}
								<Button
									variant="minimal"
									icon="external-link"
									href={newTabHref}
									target="_blank"
									rel="noopener"
								>
									Open in new tab
								</Button>
							{/if}
						{/snippet}
					</EmptyState>
				</div>
			{:else if isPdf}
				{#if pdfPages && dims && pageBox.w && dimsKey.startsWith(`${pdfPages.fileId}:`)}
					<div
						class="ev-page"
						style:width="{pageBox.w}px"
						style:height="{pageBox.h}px"
						style:--total-scale-factor={cssScale}
					>
						<div class="canvas" bind:this={canvasHost}></div>
						<div class="textLayer" bind:this={textLayerEl}></div>
						{#if shownBox && !boxOffPage}
							<div
								class="ev-box"
								style:left="{shownBox.l * 100}%"
								style:top="{shownBox.t * 100}%"
								style:width="{shownBox.w * 100}%"
								style:height="{shownBox.h * 100}%"
								title={boxTarget?.label ?? 'Flagged area'}
								aria-hidden="true"
							></div>
						{/if}
						{#if rendering}
							<div class="pagespin"><Spinner size={28} label="Rendering page" /></div>
						{/if}
					</div>
				{/if}
				{#if renderError}
					<div class="overlay">
						<Text size="sm" tone="danger">Couldn't render this page: {renderError}</Text>
					</div>
				{/if}
			{:else if textPage || textStatus === 'ready'}
				<article class="textpage" aria-label={pageHeading(curPage, file)}>
					<header class="textpage-h">
						<span>{pageHeading(curPage, file)}</span>
						{#if file?.pageBasis === 'estimated'}
							<Text as="span" size="xs" tone="muted">
								This Word file has no recorded page layout; pages are roughly page-sized chunks.
							</Text>
						{/if}
					</header>
					{#if textPage?.text}
						<pre>{#each docxParts as part, i (i)}{#if part.hl}<mark class="ev-hl">{part.text}</mark
									>{:else}{part.text}{/if}{/each}</pre>
					{:else}
						<Text size="sm" tone="muted">(no text on this page)</Text>
					{/if}
				</article>
			{/if}
			{#if loading && !failed}
				<div class="overlay"><Spinner label={isPdf ? 'Loading PDF' : 'Loading text'} /></div>
			{/if}
		</div>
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
	.bar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-1) var(--tr-space-3);
		padding: var(--tr-space-1) var(--tr-space-3);
		border-bottom: 1px solid var(--tr-outline-variant);
		background: var(--tr-surface-container-low);
	}
	.grp {
		display: flex;
		align-items: center;
		gap: var(--tr-space-1);
		min-width: 0;
	}
	.file {
		max-width: min(28rem, 100%);
	}
	.file :global(.filesel) {
		min-width: 10rem;
		max-width: 22rem;
	}
	.fname {
		font-weight: 600;
		font-size: var(--tr-text-sm);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.end {
		margin-left: auto;
	}
	.pageno {
		display: inline-flex;
		align-items: center;
		gap: 0.35em;
		font-size: var(--tr-text-sm);
		font-variant-numeric: tabular-nums;
	}
	.pageno input {
		width: 3.5em;
		text-align: center;
		font: inherit;
		color: var(--tr-on-surface);
		background: var(--tr-surface);
		border: 1px solid var(--tr-outline-variant);
		border-radius: var(--tr-radius-sm);
		padding: 2px 4px;
	}
	.pageno input:focus-visible {
		outline: 2px solid var(--tr-primary);
		outline-offset: 1px;
	}
	.total {
		color: var(--tr-on-surface-variant);
		white-space: nowrap;
	}
	.sr {
		position: absolute;
		width: 1px;
		height: 1px;
		margin: -1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	.stage {
		position: relative;
		flex: 1;
		min-height: 0;
		overflow: hidden;
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 12px;
		background: var(--tr-surface-container-high, var(--tr-surface-container));
		touch-action: none;
		overscroll-behavior: contain;
	}
	.stage.scroll {
		overflow-y: auto;
		align-items: flex-start;
		scrollbar-gutter: stable;
		touch-action: pan-y;
	}
	.stage:focus-visible {
		outline: 2px solid var(--tr-primary);
		outline-offset: -2px;
	}
	.ev-page {
		position: relative;
		flex: none;
		margin: auto;
		background: #fff;
		box-shadow: var(--tr-elevation-2);
		--scale-round-x: 1px;
		--scale-round-y: 1px;
	}
	.canvas,
	.canvas :global(canvas) {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		display: block;
	}
	.pagespin,
	.overlay {
		position: absolute;
		inset: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		pointer-events: none;
	}
	.center {
		margin: auto;
	}

	/* pdf.js text layer (after pdfjs-dist/web/pdf_viewer.css): transparent, selectable text over the canvas. */
	.ev-page :global(.textLayer) {
		position: absolute;
		inset: 0;
		overflow: clip;
		opacity: 1;
		line-height: 1;
		text-align: initial;
		letter-spacing: normal;
		word-spacing: normal;
		text-size-adjust: none;
		forced-color-adjust: none;
		transform-origin: 0 0;
		caret-color: CanvasText;
		z-index: 0;
		--min-font-size: 1;
		--text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));
		--min-font-size-inv: calc(1 / var(--min-font-size));
	}
	.ev-page :global(.textLayer :is(span, br)) {
		color: transparent;
		position: absolute;
		white-space: pre;
		cursor: text;
		transform-origin: 0% 0%;
		user-select: text;
	}
	.ev-page :global(.textLayer > :not(.markedContent)),
	.ev-page :global(.textLayer .markedContent span:not(.markedContent)) {
		z-index: 1;
		--font-height: 0;
		font-size: calc(var(--text-scale-factor) * var(--font-height));
		--scale-x: 1;
		--rotate: 0deg;
		transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv));
	}
	.ev-page :global(.textLayer .markedContent) {
		display: contents;
	}
	.ev-page :global(.textLayer span[role='img']) {
		user-select: none;
		cursor: default;
	}
	.ev-page :global(.textLayer ::selection) {
		background: color-mix(in srgb, AccentColor, transparent 50%);
		color: transparent;
	}
	.ev-page :global(.textLayer br::selection) {
		background: transparent;
	}
	.ev-page :global(.textLayer .endOfContent) {
		display: block;
		position: absolute;
		inset: 100% 0 0;
		z-index: 0;
		cursor: default;
		user-select: none;
	}
	.ev-box {
		position: absolute;
		z-index: 2;
		box-sizing: border-box;
		min-width: 6px;
		min-height: 6px;
		border: 2px solid rgb(220 38 38 / 0.95);
		background: rgb(220 38 38 / 0.12);
		border-radius: 2px;
		box-shadow: 0 0 0 3px rgb(220 38 38 / 0.25);
		pointer-events: none;
		animation: ev-box-pulse 1.2s ease-out 2;
	}
	@keyframes ev-box-pulse {
		0% {
			box-shadow: 0 0 0 0 rgb(220 38 38 / 0.6);
		}
		100% {
			box-shadow: 0 0 0 12px rgb(220 38 38 / 0);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.ev-box {
			animation: none;
		}
	}
	.ev-page :global(mark.ev-hl) {
		color: transparent;
		background: rgb(255 196 0 / 0.42);
		border-radius: 2px;
		box-shadow: 0 0 0 1px rgb(230 150 0 / 0.55);
	}

	/* Word files: one page of extracted text. */
	.textpage {
		width: min(48rem, 100%);
		min-height: 100%;
		margin: 0 auto;
		padding: var(--tr-space-4) var(--tr-space-5);
		background: var(--tr-surface);
		color: var(--tr-on-surface);
		box-shadow: var(--tr-elevation-2);
		border-radius: var(--tr-radius-sm);
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
	}
	.textpage-h {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: var(--tr-space-2);
		font-weight: 600;
		font-size: var(--tr-text-sm);
		color: var(--tr-on-surface-variant);
	}
	.textpage pre {
		margin: 0;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		font-family: inherit;
		font-size: var(--tr-text-sm);
		line-height: 1.6;
	}
	.textpage mark.ev-hl {
		background: rgb(255 196 0 / 0.45);
		color: inherit;
		border-radius: 2px;
	}
</style>
