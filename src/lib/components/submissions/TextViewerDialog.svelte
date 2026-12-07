<script lang="ts">
	// Submission text viewer: per page, what text extraction read or what the judges receive (hidden-text
	// policy and screening flags applied), with tags and a summary of pages that are empty, changed for
	// the judges, or cut by a judge's document budget. Per-file accordion, approximate page labels for
	// Word files, "Open in PDF" links into the document viewer. Opens whenever `request` changes to a new
	// object (set it to `{ doc, fileId?, page? }`).
	import {
		Accordion,
		Button,
		Callout,
		Dialog,
		EmptyState,
		Icon,
		SegmentedControl,
		Spinner,
		Tag,
		Text
	} from '@ruckc/truss-ui';
	import { tick, untrack } from 'svelte';
	import { api, errorMessage } from '#lib/client/api';
	import { submissionText } from '#lib/documents.remote';
	import type { SubmissionText, TextPage } from '#lib/server/engine/documentText';
	import {
		approxPages,
		filesOf,
		groupPages,
		kindLabel,
		pageHeading,
		type FilePages,
		type TextViewRequest
	} from '#lib/client/documents';
	import { inViewer, viewer } from '#lib/client/viewer.svelte';
	import { isolate } from '#lib/client/bidi';
	import type { DocumentFile, EvalDocument } from '#lib/types';

	let { request }: { request: TextViewRequest | null } = $props();

	$effect(() => {
		const r = request;
		if (r) untrack(() => void view(r.doc, r.fileId, r.page));
	});

	let viewing = $state<EvalDocument | null>(null);
	let viewOpen = $state(false);
	let groups = $state<FilePages[]>([]);
	let openFiles = $state<string[]>([]);
	let pagesLoading = $state(false);
	let pagesError = $state<string | null>(null);

	/** Per page: extracted vs judge text, by "fileId|page". */
	let info = $state<Map<string, TextPage>>(new Map());
	/** Per page: the judges that never see it (document over their budget). */
	let cutFor = $state<Map<string, string[]>>(new Map());
	let textInfo = $state<SubmissionText | null>(null);
	let mode = $state<'extracted' | 'judges'>('extracted');

	const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
	const pageAnchor = (fileId: string, p: number) => `pg-${fileId}-${p}`;
	const pkey = (fileId: string, page: number) => `${fileId}|${page}`;
	const trim = (s: string) => s.trim();

	/** "1, 14–22" from page numbers. */
	function ranges(nums: number[]): string {
		const s = [...new Set(nums)].sort((a, b) => a - b);
		const out: string[] = [];
		for (let i = 0; i < s.length;) {
			let j = i;
			while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
			out.push(i === j ? `${s[i]}` : `${s[i]}–${s[j]}`);
			i = j + 1;
		}
		return out.join(', ');
	}

	/** "pages 1, 14–22" (per file when there are several). */
	function where(list: { fileId: string; fileName: string; page: number }[]): string {
		const byFile = Map.groupBy(list, (p) => p.fileId);
		const multi = new Set((textInfo?.pages ?? []).map((p) => p.fileId)).size > 1;
		return [...byFile.values()]
			.map((ps) => {
				const r = `page${ps.length === 1 ? '' : 's'} ${ranges(ps.map((p) => p.page))}`;
				return multi ? `${isolate(ps[0].fileName)} ${r}` : r;
			})
			.join('; ');
	}

	const POLICY: Record<string, string> = {
		exclude: 'hidden text is removed',
		annotate: 'hidden text is kept with markers',
		include: 'hidden text is kept as ordinary text'
	};

	/** Summary lines: no text extracted, emptied / changed for judges, cut by a budget. */
	const findings = $derived.by(() => {
		const t = textInfo;
		if (!t) return [];
		const lines: { intent: 'warning' | 'neutral'; text: string }[] = [];
		const noText = t.pages.filter((p) => !trim(p.extracted));
		if (noText.length)
			lines.push({
				intent: 'warning',
				text: `No text extracted on ${where(noText)}: likely images or scans without a text layer, so judges see nothing there.`
			});
		const emptied = t.pages.filter((p) => trim(p.extracted) && !trim(p.judge));
		if (emptied.length)
			lines.push({
				intent: 'warning',
				text: `Empty for the judges on ${where(emptied)}: the text was removed before grading (${POLICY[t.hiddenTextPolicy] ?? t.hiddenTextPolicy}; check the submission's integrity findings).`
			});
		const changed = t.pages.filter(
			(p) => trim(p.judge) && trim(p.extracted) && p.judge !== p.extracted
		);
		if (changed.length)
			lines.push({
				intent: 'neutral',
				text: `Changed for the judges on ${where(changed)} (hidden text or flagged passages).`
			});
		for (const c of t.cuts) {
			const pages = c.omitted.map((o) => ({
				...o,
				fileName: t.pages.find((p) => p.fileId === o.fileId)?.fileName ?? ''
			}));
			lines.push({
				intent: 'warning',
				text: `Not sent to ${c.judges.join(', ')}: ${where(pages)}. The document is over their ${c.maxChars.toLocaleString()}-character budget, so the last pages are cut (raise it with EVALBOT_MAX_DOC_CHARS_<PROVIDER>, e.g. EVALBOT_MAX_DOC_CHARS_OPENAI_COMPATIBLE).`
			});
		}
		return lines;
	});

	function singleFile(d: EvalDocument): DocumentFile | undefined {
		const files = filesOf(d);
		return files.length === 1 ? files[0] : undefined;
	}

	/** Opens the extracted-text viewer, optionally focused on one file (and page). */
	async function view(d: EvalDocument, fileId?: string, pageNo?: number) {
		viewing = d;
		viewOpen = true;
		groups = [];
		textInfo = null;
		pagesError = null;
		pagesLoading = true;
		try {
			const q = submissionText(d.id);
			// Cached from an earlier opening: fetch again (the text or the hidden-text policy may have changed).
			if (q.ready) await q.refresh();
			const t = q.ready ? q.current : await q;
			textInfo = t;
			info = new Map(t.pages.map((p) => [pkey(p.fileId, p.page), p]));
			const cuts = t.cuts.flatMap((c) =>
				c.omitted.map((o) => ({ k: pkey(o.fileId, o.page), judges: c.judges }))
			);
			cutFor = new Map(
				[...Map.groupBy(cuts, (x) => x.k)].map(([k, xs]) => [k, xs.flatMap((x) => x.judges)])
			);
			groups = groupPages(
				d,
				t.pages.map((p) => ({
					fileId: p.fileId,
					fileName: p.fileName,
					page: p.page,
					text: p.extracted
				}))
			);
			const focus = fileId && groups.some((g) => g.fileId === fileId) ? fileId : groups[0]?.fileId;
			openFiles = [focus].filter((x): x is string => !!x);
		} catch (e) {
			pagesError = errorMessage(e);
		} finally {
			pagesLoading = false;
		}
		if (fileId && pageNo) {
			await tick();
			// Let the accordion open before scrolling.
			setTimeout(() => {
				document
					.getElementById(pageAnchor(fileId, pageNo))
					?.scrollIntoView({ block: 'start', behavior: 'smooth' });
			}, 150);
		}
	}
</script>

{#snippet pageList(g: FilePages)}
	{#if g.pages.length === 0}
		<Text size="sm" tone="muted">
			{g.file?.kind === 'docx'
				? 'No text found in this Word file.'
				: 'No text extracted — this PDF may be scanned images without a text layer.'}
		</Text>
	{:else}
		{#if approxPages(g.file)}
			<Text size="xs" tone="muted" class="approxnote">
				This Word file has no recorded page layout, so its text was split into roughly page-sized
				chunks. Page numbers are approximate.
			</Text>
		{/if}
		<div class="pages">
			{#each g.pages as p (p.page)}
				{@const t = info.get(pkey(g.fileId, p.page))}
				{@const cut = cutFor.get(pkey(g.fileId, p.page))}
				{@const extracted = t?.extracted ?? p.text}
				{@const judge = t?.judge ?? p.text}
				<section
					class="page"
					id={pageAnchor(g.fileId, p.page)}
					aria-label={`${g.fileName}, ${pageHeading(p.page, g.file).toLowerCase()}`}
				>
					<div class="pno">
						<span class="phead">
							{pageHeading(p.page, g.file)}
							{#if !trim(extracted)}
								<Tag size="sm" intent="warning">no text extracted</Tag>
							{:else if !trim(judge)}
								<Tag size="sm" intent="warning">empty for judges</Tag>
							{:else if judge !== extracted}
								<Tag size="sm" variant="outlined">changed for judges</Tag>
							{/if}
							{#if cut}
								<Tag size="sm" intent="warning">not sent to {cut.join(', ')}</Tag>
							{/if}
						</span>
						{#if viewing && g.file && g.file.kind !== 'docx'}
							<!-- eslint-disable svelte/no-navigation-without-resolve -- API file URL, not an app route -->
							<a
								href={api.documentFilePageUrl(viewing.id, g.file.id, p.page)}
								target="_blank"
								rel="noopener"
								onclick={inViewer(() => {
									if (!viewing || !g.file) return;
									viewOpen = false;
									viewer.show({ doc: viewing, fileId: g.file.id, page: p.page });
								})}
							>
								Open in PDF
							</a>
							<!-- eslint-enable svelte/no-navigation-without-resolve -->
						{/if}
					</div>
					<pre>{(mode === 'judges' ? judge : extracted) ||
							(mode === 'judges'
								? '(judges receive no text for this page)'
								: '(no text on this page)')}</pre>
				</section>
			{/each}
		</div>
	{/if}
{/snippet}

<Dialog
	bind:open={viewOpen}
	title={viewing ? `${isolate(viewing.filename)} — text` : 'Submission'}
	size="xl"
>
	{#if !pagesLoading && !pagesError && textInfo}
		<div class="top">
			<SegmentedControl
				size="sm"
				label="Text shown"
				bind:value={mode}
				options={[
					{ value: 'extracted', label: 'Extracted text' },
					{ value: 'judges', label: 'Sent to judges' }
				]}
			/>
			{#each findings as f (f.text)}
				<Callout intent={f.intent}>{f.text}</Callout>
			{/each}
			{#if !findings.length}
				<Text size="sm" tone="muted">
					Every page has text, and judges receive all of it unchanged.
				</Text>
			{/if}
		</div>
	{/if}
	{#if pagesLoading}
		<div class="center"><Spinner label="Loading pages" /></div>
	{:else if pagesError}
		<EmptyState
			intent="danger"
			icon="error"
			title="Could not load pages"
			description={pagesError}
		/>
	{:else if groups.every((g) => g.pages.length === 0)}
		<EmptyState
			icon="file"
			title="No text extracted"
			description="These files have no extractable text (a PDF may be scanned images without a text layer)."
		/>
	{:else if groups.length === 1}
		{@render pageList(groups[0])}
	{:else}
		<Accordion
			multiple
			bind:open={openFiles}
			items={groups.map((g) => ({ id: g.fileId, title: isolate(g.fileName) }))}
		>
			{#snippet title(id)}
				{@const g = groups.find((x) => x.fileId === id)}
				<span class="acctitle">
					<Icon name="file" size={14} />
					{#if g?.file}<span class="kind">{kindLabel(g.file)}</span>{/if}
					<span class="fname">{g?.fileName}</span>
					<Text as="span" size="xs" tone="muted">
						{approxPages(g?.file) ? '~' : ''}{plural(g?.pages.length ?? 0, 'page')}
					</Text>
				</span>
			{/snippet}
			{#snippet body(id)}
				{@const g = groups.find((x) => x.fileId === id)}
				{#if g}{@render pageList(g)}{/if}
			{/snippet}
		</Accordion>
	{/if}
	{#snippet footer()}
		{#if viewing && filesOf(viewing).length <= 1}
			{@const only = singleFile(viewing)}
			{#if only?.kind === 'docx'}
				<Button
					variant="outlined"
					icon="download"
					href={api.documentFilePageUrl(viewing.id, only.id)}
					download={only.filename}
				>
					Download
				</Button>
			{:else}
				<Button
					variant="outlined"
					icon="file"
					onclick={() => {
						if (!viewing) return;
						const d = viewing;
						viewOpen = false;
						viewer.show({ doc: d, fileId: only?.id });
					}}
				>
					Open PDF
				</Button>
			{/if}
		{/if}
		<Button variant="filled" onclick={() => (viewOpen = false)}>Close</Button>
	{/snippet}
</Dialog>

<style>
	.fname {
		overflow-wrap: break-word;
		min-width: 0;
	}
	.kind {
		font-size: var(--tr-text-xs);
		font-weight: 600;
		color: var(--tr-on-surface-variant);
	}
	:global(.approxnote) {
		margin-bottom: var(--tr-space-2);
	}
	.top {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		margin-bottom: var(--tr-space-3);
	}
	.phead {
		display: inline-flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-1);
	}
	.center {
		display: flex;
		justify-content: center;
		padding: var(--tr-space-6);
	}
	.acctitle {
		display: inline-flex;
		align-items: center;
		gap: var(--tr-space-1);
		min-width: 0;
	}
	.pages {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
	}
	.page {
		border: 1px solid var(--tr-outline-variant);
		border-radius: var(--tr-radius-sm);
	}
	.pno {
		display: flex;
		justify-content: space-between;
		gap: var(--tr-space-2);
		padding: var(--tr-space-1) var(--tr-space-2);
		background: var(--tr-surface-container);
		font-size: var(--tr-text-xs);
		font-weight: 600;
		color: var(--tr-on-surface-variant);
	}
	.pno a {
		font-weight: 400;
		color: var(--tr-primary);
	}
	pre {
		margin: 0;
		padding: var(--tr-space-2);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		font-family: var(--tr-font-mono);
		font-size: var(--tr-text-xs);
	}
</style>
