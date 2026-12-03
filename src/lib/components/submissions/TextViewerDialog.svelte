<script lang="ts">
	// Extracted-text viewer for one submission: per-file accordion, approximate page labels for Word
	// files, and "Open in PDF" links into the document viewer. Opens whenever `request` changes to a
	// new object (set it to `{ doc, fileId?, page? }`).
	import { Accordion, Button, Dialog, EmptyState, Icon, Spinner, Text } from '@ruckc/truss-ui';
	import { tick, untrack } from 'svelte';
	import { api, errorMessage } from '#lib/client/api';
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

	const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
	const pageAnchor = (fileId: string, p: number) => `pg-${fileId}-${p}`;

	function singleFile(d: EvalDocument): DocumentFile | undefined {
		const files = filesOf(d);
		return files.length === 1 ? files[0] : undefined;
	}

	/** Opens the extracted-text viewer, optionally focused on one file (and page). */
	async function view(d: EvalDocument, fileId?: string, pageNo?: number) {
		viewing = d;
		viewOpen = true;
		groups = [];
		pagesError = null;
		pagesLoading = true;
		try {
			groups = groupPages(d, await api.documentPages(d.id));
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
				<section
					class="page"
					id={pageAnchor(g.fileId, p.page)}
					aria-label={`${g.fileName}, ${pageHeading(p.page, g.file).toLowerCase()}`}
				>
					<div class="pno">
						<span>{pageHeading(p.page, g.file)}</span>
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
					<pre>{p.text || '(no text on this page)'}</pre>
				</section>
			{/each}
		</div>
	{/if}
{/snippet}

<Dialog
	bind:open={viewOpen}
	title={viewing ? `${isolate(viewing.filename)} — extracted text` : 'Submission'}
	size="xl"
>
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
