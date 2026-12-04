<!--
	A Word file's extracted text, one page at a time, with the same jump API as truss-pdf's PdfViewer
	(`goTo({ page })`, `goTo({ page?, quote, strict? })` → found / partial / missing), so the review
	panel drives it like a PDF. The quote is found with truss-pdf's `findQuote` and highlighted in
	plain text (no {@html}). truss-pdf has no text mode yet (planned upstream).
-->
<script lang="ts">
	import { Button, Tag, Text } from '@ruckc/truss-ui';
	import { findQuote, type PdfGoToResult, type PdfTarget } from '@ruckc/truss-pdf';
	import { tick, untrack, type Snippet } from 'svelte';
	import { approxPages, pageHeading } from '#lib/client/documents';
	import type { DocumentFile, DocumentPage } from '#lib/types';

	let {
		file,
		pages,
		page = $bindable(1),
		pageCount = $bindable(0),
		target = null,
		ontarget = undefined,
		actions = undefined
	}: {
		file: DocumentFile;
		/** This file's pages of text. */
		pages: DocumentPage[];
		page?: number;
		/** Read-only: the number of pages. */
		pageCount?: number;
		/** Applied once, and again when it changes. */
		target?: PdfTarget | null;
		ontarget?: (result: PdfGoToResult, target: PdfTarget) => void;
		/** Extra controls at the end of the toolbar. */
		actions?: Snippet;
	} = $props();

	const total = $derived(Math.max(pages.at(-1)?.page ?? 0, file.pageCount ?? 0));
	$effect(() => {
		pageCount = total;
	});
	const approx = $derived(approxPages(file));
	const textOf = (n: number) => pages.find((p) => p.page === n)?.text ?? '';
	const clamp = (n: number) => Math.min(Math.max(1, Math.round(n)), Math.max(1, total));

	let stageEl = $state<HTMLElement>();
	let hl = $state.raw<{ page: number; quote: string; status: PdfGoToResult } | null>(null);
	let pageInput = $derived(String(page));

	function go(n: number) {
		page = clamp(n);
	}

	/** Goes to a page or a quote (on `page` first, then the nearest page with an exact match). */
	export function goTo(t: PdfTarget): Promise<PdfGoToResult> {
		let result: PdfGoToResult = 'found';
		const valid = (p: unknown): p is number =>
			typeof p === 'number' && Number.isInteger(p) && p >= 1 && p <= total;
		if ('quote' in t && typeof t.quote === 'string') {
			const q = t.quote;
			const from = valid(t.page) ? t.page : page;
			const rest = Array.from({ length: total }, (_, i) => i + 1)
				.filter((k) => k !== from)
				.sort((a, b) => Math.abs(a - from) - Math.abs(b - from) || a - b);
			const order = t.strict && valid(t.page) ? [from] : [from, ...rest];
			let partial: number | null = null;
			let found: number | null = null;
			for (const k of order) {
				const m = findQuote([textOf(k)], q);
				if (m?.exact) {
					found = k;
					break;
				}
				partial ??= m ? k : null;
			}
			const at = found ?? partial ?? from;
			result = found !== null ? 'found' : partial !== null ? 'partial' : 'missing';
			hl = { page: at, quote: q, status: result };
			go(at);
		} else if ('page' in t && valid(t.page) && !('x' in t && typeof t.x === 'number')) {
			hl = null;
			go(t.page);
		} else result = 'missing';
		ontarget?.(result, t);
		void revealMark();
		return Promise.resolve(result);
	}

	$effect(() => {
		const t = target;
		if (t) untrack(() => void goTo(t));
	});

	const text = $derived(textOf(page));
	const parts = $derived.by(() => {
		const h = hl;
		if (!h || h.page !== page || h.status === 'missing') return [{ text, hl: false }];
		return splitHighlighted(text, findQuote([text], h.quote)?.ranges ?? []);
	});

	/** The text as plain and highlighted parts (one segment: ranges sorted, overlaps joined). */
	function splitHighlighted(s: string, ranges: { start: number; end: number }[]) {
		const out: { text: string; hl: boolean }[] = [];
		let at = 0;
		for (const { start, end } of ranges.toSorted((a, b) => a.start - b.start)) {
			const a = Math.max(start, at);
			if (end <= a) continue;
			if (a > at) out.push({ text: s.slice(at, a), hl: false });
			out.push({ text: s.slice(a, end), hl: true });
			at = end;
		}
		if (at < s.length) out.push({ text: s.slice(at), hl: false });
		return out;
	}

	/** Brings the highlight into view. */
	async function revealMark() {
		await tick();
		const el = stageEl;
		const mark = el?.querySelector('mark');
		if (!el || !mark) return;
		const top = mark.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
		el.scrollTop = Math.max(0, top - el.clientHeight / 3);
	}

	// A new page starts at its top.
	$effect(() => {
		void page;
		const el = stageEl;
		if (el) void tick().then(() => (hl?.page === page ? undefined : (el.scrollTop = 0)));
	});

	function commitPageInput() {
		const n = Number.parseInt(pageInput, 10);
		if (Number.isFinite(n)) go(n);
		pageInput = String(page);
	}

	function onKey(e: KeyboardEvent) {
		if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
		if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select')) return;
		const steps: Record<string, number> = { ArrowRight: 1, PageDown: 1, ArrowLeft: -1, PageUp: -1 };
		if (e.key in steps) go(page + steps[e.key]);
		else if (e.key === 'Home') go(1);
		else if (e.key === 'End') go(total);
		else return;
		e.preventDefault();
	}

	const status = $derived.by(() => {
		if (!hl || hl.page !== page) return null;
		if (hl.status === 'found') return { text: 'Quote highlighted', intent: 'success' as const };
		if (hl.status === 'partial')
			return { text: 'Part of the quote highlighted', intent: 'warning' as const };
		return { text: 'Quote not found on this page', intent: 'danger' as const };
	});
	const announce = $derived(
		total ? `${approx ? 'Page ~' : 'Page '}${page} of ${approx ? '~' : ''}${total}` : ''
	);
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="tp" onkeydown={onKey}>
	<div class="bar" role="group" aria-label="Document controls">
		<div class="grp">
			<Button
				size="sm"
				variant="minimal"
				icon="chevron-left"
				aria-label="Previous page"
				disabled={page <= 1}
				onclick={() => go(page - 1)}
			/>
			<label class="pageno">
				<span class="sr">Page number</span>
				<input
					type="text"
					inputmode="numeric"
					size="3"
					bind:value={pageInput}
					onchange={commitPageInput}
					onkeydown={(e) => e.key === 'Enter' && commitPageInput()}
					onfocus={(e) => e.currentTarget.select()}
				/>
				<span class="total">of {approx ? '~' : ''}{total || '…'}</span>
			</label>
			<Button
				size="sm"
				variant="minimal"
				icon="chevron-right"
				aria-label="Next page"
				disabled={!total || page >= total}
				onclick={() => go(page + 1)}
			/>
		</div>
		<div class="grp" aria-live="polite">
			{#if status}<Tag size="sm" intent={status.intent}>{status.text}</Tag>{/if}
		</div>
		{#if actions}<div class="grp end">{@render actions()}</div>{/if}
	</div>
	<div class="sr" aria-live="polite" aria-atomic="true">{announce}</div>
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<div
		class="stage"
		bind:this={stageEl}
		tabindex="0"
		role="region"
		aria-label={`${file.filename}, ${announce.toLowerCase()}`}
	>
		<article class="textpage" aria-label={pageHeading(page, file)}>
			<header class="textpage-h">
				<span>{pageHeading(page, file)}</span>
				{#if approx}
					<Text as="span" size="xs" tone="muted">
						This Word file has no recorded page layout; pages are roughly page-sized chunks.
					</Text>
				{/if}
			</header>
			{#if text}
				<pre>{#each parts as part, i (i)}{#if part.hl}<mark>{part.text}</mark
							>{:else}{part.text}{/if}{/each}</pre>
			{:else}
				<Text size="sm" tone="muted">(no text on this page)</Text>
			{/if}
		</article>
	</div>
</div>

<style>
	.tp {
		flex: 1;
		min-width: 0;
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
	.grp:empty {
		display: none;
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
		border: 1px solid var(--tr-outline);
		border-radius: var(--tr-radius-sm);
		padding: 2px 4px;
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
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		padding: 12px;
		background: var(--tr-surface-container-high, var(--tr-surface-container));
		scrollbar-gutter: stable;
	}
	.stage:focus-visible {
		outline: 2px solid var(--tr-primary);
		outline-offset: -2px;
	}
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
	pre {
		margin: 0;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		font-family: inherit;
		font-size: var(--tr-text-sm);
		line-height: 1.6;
	}
	mark {
		background: rgb(255 196 0 / 0.45);
		color: inherit;
		border-radius: 2px;
	}
</style>
