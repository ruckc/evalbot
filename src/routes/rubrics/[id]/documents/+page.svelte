<script lang="ts">
	import {
		Badge,
		Button,
		Dialog,
		EmptyState,
		FileUpload,
		Panel,
		RelativeTime,
		Spinner,
		Table,
		Text,
		dialogs,
		toasts,
		type UploadItem
	} from '@ruckc/truss-ui';
	import { api, errorMessage } from '#lib/client/api';
	import { fmtBytes } from '#lib/client/criteria';
	import { getRubricLive } from '#lib/client/live.svelte';
	import type { DocumentPage, EvalDocument } from '#lib/types';

	const getLive = getRubricLive();
	const live = $derived(getLive());

	let uploads = $state<UploadItem[]>([]);

	let viewing = $state<EvalDocument | null>(null);
	let viewOpen = $state(false);
	let pages = $state<DocumentPage[]>([]);
	let pagesLoading = $state(false);
	let pagesError = $state<string | null>(null);

	const docs = $derived(live.documents.toSorted((a, b) => a.filename.localeCompare(b.filename)));

	async function upload(file: File, onProgress: (pct: number) => void, signal: AbortSignal) {
		try {
			const created = await api.uploadDocuments(live.id, [file], onProgress, signal);
			for (const d of created) live.documents = [...live.documents.filter((x) => x.id !== d.id), d];
			if (!created.length) await live.refreshDocuments();
			live.scheduleResults();
			// Clear finished items from the list after a moment.
			setTimeout(() => (uploads = uploads.filter((u) => u.status !== 'done')), 2500);
		} catch (e) {
			return { error: errorMessage(e) };
		}
	}

	async function remove(d: EvalDocument) {
		const ok = await dialogs.confirm(`Delete “${d.filename}” and all of its grades?`, {
			title: 'Delete document',
			intent: 'danger',
			okLabel: 'Delete'
		});
		if (!ok) return;
		try {
			await api.deleteDocument(d.id);
			live.documents = live.documents.filter((x) => x.id !== d.id);
			live.scheduleResults(100);
		} catch (e) {
			toasts.danger(errorMessage(e));
		}
	}

	async function view(d: EvalDocument) {
		viewing = d;
		viewOpen = true;
		pages = [];
		pagesError = null;
		pagesLoading = true;
		try {
			pages = await api.documentPages(d.id);
		} catch (e) {
			pagesError = errorMessage(e);
		} finally {
			pagesLoading = false;
		}
	}

	async function gradeDoc(d: EvalDocument) {
		try {
			const r = await api.grade(live.id, { documentIds: [d.id] });
			toasts.success(
				`${r.queued} grading task${r.queued === 1 ? '' : 's'} queued for ${d.filename}`
			);
		} catch (e) {
			toasts.danger(errorMessage(e));
		}
	}
</script>

<div class="stack">
	<Panel
		title="Upload proposals"
		subtitle="PDF only. Text is extracted per page so judges can cite page numbers."
	>
		<FileUpload
			bind:files={uploads}
			accept=".pdf,application/pdf"
			multiple
			label="Proposal PDFs"
			{upload}
		/>
	</Panel>

	<Panel title="Documents" subtitle={`${docs.length} document${docs.length === 1 ? '' : 's'}`}>
		{#if docs.length === 0}
			<EmptyState
				icon="file"
				title="No documents yet"
				description="Drop proposal PDFs above. Each one is graded against every leaf criterion by every enabled judge."
			/>
		{:else}
			<Table
				dense
				hover
				stickyHeader
				columns={[
					'File',
					{ header: 'Status', width: '8rem' },
					{ header: 'Pages', align: 'end', width: '5rem' },
					{ header: 'Size', align: 'end', width: '6rem' },
					{ header: 'Uploaded', width: '9rem' },
					{ header: '', width: '16rem' }
				]}
			>
				{#each docs as d (d.id)}
					<tr>
						<td>
							<strong class="fname">{d.filename}</strong>
							{#if d.error}<Text as="div" size="xs" tone="danger">{d.error}</Text>{/if}
						</td>
						<td>
							<Badge
								status={d.status}
								statusMap={{ processing: 'primary', ready: 'success', error: 'danger' }}
								dot
							>
								{d.status}
							</Badge>
						</td>
						<td class="num">{d.pageCount || '—'}</td>
						<td class="num">{fmtBytes(d.sizeBytes)}</td>
						<td><RelativeTime value={d.uploadedAt} /></td>
						<td>
							<div class="acts">
								<Button
									size="sm"
									variant="minimal"
									icon="eye"
									disabled={d.status !== 'ready'}
									onclick={() => view(d)}
								>
									Text
								</Button>
								<Button
									size="sm"
									variant="minimal"
									icon="external-link"
									href={api.documentFileUrl(d.id)}
									target="_blank"
									rel="noopener"
								>
									PDF
								</Button>
								<Button
									size="sm"
									variant="minimal"
									icon="play"
									disabled={d.status !== 'ready'}
									onclick={() => gradeDoc(d)}
								>
									Grade
								</Button>
								<Button
									size="sm"
									variant="minimal"
									intent="danger"
									icon="trash"
									aria-label={`Delete ${d.filename}`}
									onclick={() => remove(d)}
								/>
							</div>
						</td>
					</tr>
				{/each}
			</Table>
		{/if}
	</Panel>
</div>

<Dialog
	bind:open={viewOpen}
	title={viewing ? `${viewing.filename} — extracted text` : 'Document'}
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
	{:else if pages.length === 0}
		<EmptyState
			icon="file"
			title="No text extracted"
			description="This PDF may be scanned images without a text layer."
		/>
	{:else}
		<div class="pages">
			{#each pages as p (p.page)}
				<section class="page" aria-label={`Page ${p.page}`}>
					<div class="pno">Page {p.page}</div>
					<pre>{p.text || '(no text on this page)'}</pre>
				</section>
			{/each}
		</div>
	{/if}
	{#snippet footer()}
		{#if viewing}
			<Button
				variant="outlined"
				icon="external-link"
				href={api.documentFileUrl(viewing.id)}
				target="_blank"
				rel="noopener"
			>
				Open PDF
			</Button>
		{/if}
		<Button variant="filled" onclick={() => (viewOpen = false)}>Close</Button>
	{/snippet}
</Dialog>

<style>
	.stack {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
	}
	.num {
		text-align: end;
		font-variant-numeric: tabular-nums;
	}
	.fname {
		overflow-wrap: anywhere;
	}
	.acts {
		display: flex;
		gap: var(--tr-space-1);
		justify-content: flex-end;
		flex-wrap: wrap;
	}
	.center {
		display: flex;
		justify-content: center;
		padding: var(--tr-space-6);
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
		padding: var(--tr-space-1) var(--tr-space-2);
		background: var(--tr-surface-container);
		font-size: var(--tr-text-xs);
		font-weight: 600;
		color: var(--tr-on-surface-variant);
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
