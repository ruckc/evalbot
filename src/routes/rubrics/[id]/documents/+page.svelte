<script lang="ts">
	import {
		Accordion,
		Badge,
		Button,
		Callout,
		Dialog,
		EmptyState,
		FileUpload,
		Icon,
		Panel,
		RelativeTime,
		SegmentedControl,
		Spinner,
		Table,
		Tag,
		Text,
		dialogs,
		toasts,
		type UploadItem
	} from '@ruckc/truss-ui';
	import { SvelteSet } from 'svelte/reactivity';
	import { api, errorMessage, type ZipMode } from '#lib/client/api';
	import { fmtBytes } from '#lib/client/criteria';
	import { filesOf, groupPages, type FilePages } from '#lib/client/documents';
	import { getRubricLive } from '#lib/client/live.svelte';
	import type { EvalDocument } from '#lib/types';

	const getLive = getRubricLive();
	const live = $derived(getLive());

	const ACCEPT = '.pdf,.zip,application/pdf,application/zip,application/x-zip-compressed';
	const COLS = 8;

	let uploads = $state<UploadItem[]>([]);
	let zipMode = $state<ZipMode>('single');
	const zipQueued = $derived(uploads.some((u) => isZip(u.file)));

	let viewing = $state<EvalDocument | null>(null);
	let viewOpen = $state(false);
	let groups = $state<FilePages[]>([]);
	let openFiles = $state<string[]>([]);
	let pagesLoading = $state(false);
	let pagesError = $state<string | null>(null);

	const expanded = new SvelteSet<string>();

	const docs = $derived(live.documents.toSorted((a, b) => a.filename.localeCompare(b.filename)));

	function isZip(f: File | undefined) {
		if (!f) return false;
		return /\.zip$/i.test(f.name) || f.type === 'application/zip' || f.type.includes('x-zip');
	}

	function expandable(d: EvalDocument) {
		return d.source === 'zip' || filesOf(d).length > 1 || (d.skipped?.length ?? 0) > 0;
	}

	function toggle(id: string) {
		if (expanded.has(id)) expanded.delete(id);
		else expanded.add(id);
	}

	async function upload(file: File, onProgress: (pct: number) => void, signal: AbortSignal) {
		try {
			const created = await api.uploadDocuments(live.id, [file], onProgress, signal, zipMode);
			for (const d of created) live.documents = [...live.documents.filter((x) => x.id !== d.id), d];
			if (!created.length) await live.refreshDocuments();
			live.scheduleResults();
			if (isZip(file) && created.length > 1)
				toasts.success(`${file.name}: ${created.length} submissions created`);
			// Show what was skipped inside a zip.
			for (const d of created) if (d.source === 'zip' && d.skipped?.length) expanded.add(d.id);
			// Clear finished items from the list after a moment.
			setTimeout(() => (uploads = uploads.filter((u) => u.status !== 'done')), 2500);
		} catch (e) {
			return { error: errorMessage(e) };
		}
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

	/** Opens the extracted-text viewer, optionally focused on one file. */
	async function view(d: EvalDocument, fileId?: string) {
		viewing = d;
		viewOpen = true;
		groups = [];
		pagesError = null;
		pagesLoading = true;
		try {
			groups = groupPages(d, await api.documentPages(d.id));
			openFiles = [fileId ?? groups[0]?.fileId].filter((x): x is string => !!x);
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

	/** PDF link for a single-file submission (multi-file ones link each file in the expanded row). */
	function singlePdfUrl(d: EvalDocument): string | undefined {
		const files = filesOf(d);
		if (files.length > 1) return undefined;
		return files[0] ? api.documentFilePageUrl(d.id, files[0].id) : api.documentFileUrl(d.id);
	}

	function skippedSummary(d: EvalDocument) {
		const n = d.skipped?.length ?? 0;
		return `${n} file${n === 1 ? ' was' : 's were'} skipped`;
	}

	const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
</script>

<div class="stack">
	<Panel
		title="Upload submissions"
		subtitle="PDFs or .zip archives of PDFs. Text is extracted per page so judges can cite file and page."
	>
		<div class="upload">
			<FileUpload
				bind:files={uploads}
				accept={ACCEPT}
				multiple
				label="Submission files"
				hint="PDF or .zip"
				{upload}
			/>
			<div class="zipmode" class:active={zipQueued}>
				<Icon name="archive" size={14} />
				<span class="ziplabel">Zip files</span>
				<SegmentedControl
					size="sm"
					label="How to treat zip files"
					bind:value={zipMode}
					options={[
						{ value: 'single', label: 'Each zip is one submission' },
						{ value: 'split', label: 'Split PDFs into separate submissions' }
					]}
				/>
				<Text as="span" size="xs" tone="muted">
					{zipMode === 'single'
						? 'All PDFs in a zip are evaluated together, in file-name order, as one applicant’s submission.'
						: 'Every PDF in a zip becomes its own submission, graded on its own.'}
				</Text>
			</div>
		</div>
	</Panel>

	<Panel title="Submissions" subtitle={plural(docs.length, 'submission')}>
		{#if docs.length === 0}
			<EmptyState
				icon="file"
				title="No submissions yet"
				description="Upload PDFs, or a .zip containing one submission's PDFs. Each submission is graded against every leaf criterion by every enabled judge."
			/>
		{:else}
			<Table
				dense
				hover
				stickyHeader
				columns={[
					{ header: '', width: '2.25rem' },
					'Submission',
					{ header: 'Status', width: '6.5rem' },
					{ header: 'Files', align: 'end', width: '3.5rem' },
					{ header: 'Pages', align: 'end', width: '4rem' },
					{ header: 'Size', align: 'end', width: '5rem' },
					{ header: 'Uploaded', width: '6.5rem' },
					{ header: '', width: '9.5rem' }
				]}
			>
				{#each docs as d (d.id)}
					{@const files = filesOf(d)}
					{@const open = expanded.has(d.id)}
					{@const pdf = singlePdfUrl(d)}
					<tr class:open>
						<td class="exp">
							{#if expandable(d)}
								<Button
									size="sm"
									variant="minimal"
									icon={open ? 'chevron-down' : 'chevron-right'}
									aria-label={`${open ? 'Hide' : 'Show'} files of ${d.filename}`}
									aria-expanded={open}
									aria-controls={`files-${d.id}`}
									onclick={() => toggle(d.id)}
								/>
							{/if}
						</td>
						<td>
							<div class="name">
								<span
									class="src"
									title={d.source === 'zip' ? 'Uploaded as a .zip' : 'Uploaded as a PDF'}
								>
									<Icon name={d.source === 'zip' ? 'archive' : 'file'} size={14} />
									<span class="srclabel">{d.source === 'zip' ? 'ZIP' : 'PDF'}</span>
								</span>
								<strong class="fname">{d.filename}</strong>
							</div>
							{#if d.skipped?.length}
								<Tag size="sm" intent="warning" icon="warning" title={skippedSummary(d)}>
									{d.skipped.length} skipped
								</Tag>
							{/if}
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
						<td class="num">{files.length || '—'}</td>
						<td class="num">{d.pageCount || '—'}</td>
						<td class="num">{fmtBytes(d.sizeBytes)}</td>
						<td><RelativeTime value={d.uploadedAt} /></td>
						<td>
							<div class="acts">
								<Button
									size="sm"
									variant="minimal"
									icon="eye"
									aria-label={`View extracted text of ${d.filename}`}
									disabled={d.status !== 'ready'}
									onclick={() => view(d)}
								/>
								{#if pdf}
									<Button
										size="sm"
										variant="minimal"
										icon="external-link"
										aria-label={`Open ${d.filename} PDF`}
										href={pdf}
										target="_blank"
										rel="noopener"
									/>
								{/if}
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
					{#if open}
						<tr class="detail" id={`files-${d.id}`}>
							<td></td>
							<td colspan={COLS - 1}>
								<div class="files">
									{#if d.skipped?.length}
										<Callout intent="warning" title={`${skippedSummary(d)}`}>
											<ul class="skipped">
												{#each d.skipped as s (s.path)}
													<li><code>{s.path}</code> — {s.reason}</li>
												{/each}
											</ul>
										</Callout>
									{/if}
									{#if files.length === 0}
										<Text size="sm" tone="muted">No PDF files in this submission.</Text>
									{:else}
										<ol class="filelist" aria-label={`Files of ${d.filename}`}>
											{#each files as f, i (f.id)}
												<li class="file">
													<span class="ord">{i + 1}</span>
													<div class="fmain">
														<span class="fname">{f.filename}</span>
														{#if f.archivePath && f.archivePath !== f.filename}
															<Text as="span" size="xs" tone="muted" class="apath">
																{f.archivePath}
															</Text>
														{/if}
														{#if f.error}
															<Text as="span" size="xs" tone="danger">{f.error}</Text>
														{/if}
													</div>
													<span class="fmeta">
														{plural(f.pageCount, 'page')} · {fmtBytes(f.sizeBytes)}
													</span>
													<Badge
														status={f.status}
														statusMap={{ ready: 'success', error: 'danger' }}
														dot
													>
														{f.status}
													</Badge>
													<span class="facts">
														<Button
															size="sm"
															variant="minimal"
															icon="eye"
															disabled={f.status !== 'ready' || d.status !== 'ready'}
															onclick={() => view(d, f.id)}
														>
															Text
														</Button>
														<Button
															size="sm"
															variant="minimal"
															icon="external-link"
															href={api.documentFilePageUrl(d.id, f.id)}
															target="_blank"
															rel="noopener"
														>
															Open PDF
														</Button>
													</span>
												</li>
											{/each}
										</ol>
									{/if}
								</div>
							</td>
						</tr>
					{/if}
				{/each}
			</Table>
		{/if}
	</Panel>
</div>

{#snippet pageList(g: FilePages)}
	{#if g.pages.length === 0}
		<Text size="sm" tone="muted">
			No text extracted — this PDF may be scanned images without a text layer.
		</Text>
	{:else}
		<div class="pages">
			{#each g.pages as p (p.page)}
				<section class="page" aria-label={`${g.fileName}, page ${p.page}`}>
					<div class="pno">
						<span>Page {p.page}</span>
						{#if viewing && g.file}
							<!-- eslint-disable svelte/no-navigation-without-resolve -- API file URL, not an app route -->
							<a
								href={api.documentFilePageUrl(viewing.id, g.file.id, p.page)}
								target="_blank"
								rel="noopener"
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
	title={viewing ? `${viewing.filename} — extracted text` : 'Submission'}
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
			description="These PDFs may be scanned images without a text layer."
		/>
	{:else if groups.length === 1}
		{@render pageList(groups[0])}
	{:else}
		<Accordion
			multiple
			bind:open={openFiles}
			items={groups.map((g) => ({ id: g.fileId, title: g.fileName }))}
		>
			{#snippet title(id)}
				{@const g = groups.find((x) => x.fileId === id)}
				<span class="acctitle">
					<Icon name="file" size={14} />
					<span class="fname">{g?.fileName}</span>
					<Text as="span" size="xs" tone="muted">{plural(g?.pages.length ?? 0, 'page')}</Text>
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
			{@const pdf = singlePdfUrl(viewing)}
			<Button
				variant="outlined"
				icon="external-link"
				href={pdf ?? api.documentFileUrl(viewing.id)}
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
	.upload {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
	}
	.zipmode {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-1) var(--tr-space-2);
		color: var(--tr-on-surface-variant);
		opacity: 0.8;
	}
	.zipmode.active,
	.zipmode:focus-within,
	.zipmode:hover {
		opacity: 1;
	}
	.ziplabel {
		font-size: var(--tr-text-sm);
		font-weight: 600;
	}
	.num {
		text-align: end;
		font-variant-numeric: tabular-nums;
	}
	.exp {
		padding-inline: 0;
		text-align: center;
	}
	.name {
		display: flex;
		align-items: baseline;
		gap: var(--tr-space-2);
		min-width: 12rem;
	}
	.src {
		display: inline-flex;
		align-items: center;
		gap: 2px;
		flex: none;
		align-self: center;
		font-size: var(--tr-text-xs);
		font-weight: 600;
		color: var(--tr-on-surface-variant);
	}
	.srclabel {
		letter-spacing: 0.02em;
	}
	.fname {
		overflow-wrap: break-word;
		min-width: 0;
	}
	.acts {
		display: flex;
		gap: 2px;
		justify-content: flex-end;
		flex-wrap: nowrap;
	}
	tr.detail > td {
		background: var(--tr-surface-container-low);
	}
	.files {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		padding-block: var(--tr-space-1);
	}
	.skipped {
		margin: 0;
		padding-left: var(--tr-space-4);
		font-size: var(--tr-text-sm);
	}
	.skipped code {
		overflow-wrap: anywhere;
	}
	.filelist {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
	}
	.file {
		display: grid;
		grid-template-columns: 1.5rem minmax(0, 1fr) auto auto auto;
		align-items: center;
		gap: var(--tr-space-1) var(--tr-space-2);
		padding-block: var(--tr-space-1);
		border-top: 1px solid var(--tr-outline-variant);
	}
	.file:first-child {
		border-top: none;
	}
	.ord {
		color: var(--tr-on-surface-variant);
		font-size: var(--tr-text-xs);
		font-variant-numeric: tabular-nums;
		text-align: end;
	}
	.fmain {
		display: flex;
		flex-direction: column;
		min-width: 0;
		font-size: var(--tr-text-sm);
	}
	.fmain :global(.apath) {
		overflow-wrap: anywhere;
	}
	.fmeta {
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
	.facts {
		display: flex;
		gap: var(--tr-space-1);
	}
	@media (max-width: 720px) {
		.file {
			grid-template-columns: 1.5rem minmax(0, 1fr) auto;
		}
		.fmeta {
			grid-column: 2;
		}
		.facts {
			grid-column: 2 / -1;
		}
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
