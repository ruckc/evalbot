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
	import { tick } from 'svelte';
	import { replaceState } from '$app/navigation';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { api, errorMessage, type ZipMode } from '#lib/client/api';
	import { fmtBytes } from '#lib/client/criteria';
	import {
		approxPages,
		filesOf,
		gradeContentOutdated,
		groupPages,
		kindLabel,
		pageBasisHint,
		pageHeading,
		type FilePages
	} from '#lib/client/documents';
	import { getRubricLive } from '#lib/client/live.svelte';
	import { inViewer, viewer } from '#lib/client/viewer.svelte';
	import type { DocumentFile, EvalDocument } from '#lib/types';

	const getLive = getRubricLive();
	const live = $derived(getLive());

	const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
	const ACCEPT = `.pdf,.docx,.zip,application/pdf,${DOCX_MIME},application/zip,application/x-zip-compressed`;
	const COLS = 8;
	const NO_SOURCE =
		"The original archive wasn't kept for this submission — use Add files to upload the skipped files.";

	let uploads = $state<UploadItem[]>([]);
	let zipMode = $state<ZipMode>('single');
	const zipQueued = $derived(uploads.some((u) => isZip(u.file)));

	let viewing = $state<EvalDocument | null>(null);
	let viewOpen = $state(false);
	let groups = $state<FilePages[]>([]);
	let openFiles = $state<string[]>([]);
	let pagesLoading = $state(false);
	let pagesError = $state<string | null>(null);

	// "Add files" dialog
	let addTarget = $state<EvalDocument | null>(null);
	let addOpen = $state(false);
	let addUploads = $state<UploadItem[]>([]);
	let addResults = $state<
		{ file: string; added: string[]; skipped: { path: string; reason: string }[] }[]
	>([]);

	let reprocessing = $state<string | null>(null);
	let regrading = $state<string | null>(null);

	const expanded = new SvelteSet<string>();

	const docs = $derived(live.documents.toSorted((a, b) => a.filename.localeCompare(b.filename)));

	function isZip(f: File | undefined) {
		if (!f) return false;
		return /\.zip$/i.test(f.name) || f.type === 'application/zip' || f.type.includes('x-zip');
	}

	function toggle(id: string) {
		if (expanded.has(id)) expanded.delete(id);
		else expanded.add(id);
	}

	/** Replaces a submission in the live store with the server's copy. */
	function putDoc(d: EvalDocument) {
		live.documents = [...live.documents.filter((x) => x.id !== d.id), d];
		live.scheduleResults(300);
	}

	/** The submission's cells: whether any are graded, and whether any graded on older content. */
	function gradeState(d: EvalDocument) {
		let graded = false;
		let outdated = false;
		let pending = false;
		for (const c of live.matrix?.cells ?? []) {
			if (c.documentId !== d.id) continue;
			if (c.pending) pending = true;
			for (const g of c.grades) {
				if (g.status !== 'done') continue;
				graded = true;
				if (gradeContentOutdated(g, d)) outdated = true;
			}
		}
		return { graded, outdated, pending };
	}

	/**
	 * Called after files were added / removed / reprocessed. The "grades outdated" notice follows from
	 * the new contentHash (already in live.documents) vs. the grades' documentHash — no extra state.
	 */
	function contentChanged(d: EvalDocument) {
		expanded.add(d.id);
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

	function openAdd(d: EvalDocument) {
		addTarget = d;
		addUploads = [];
		addResults = [];
		addOpen = true;
	}

	async function addUpload(file: File, onProgress: (pct: number) => void, signal: AbortSignal) {
		const target = addTarget;
		if (!target) return { error: 'No submission selected' };
		const current = live.documents.find((x) => x.id === target.id) ?? target;
		const before = new Set((current.skipped ?? []).map((s) => `${s.path}\u0000${s.reason}`));
		try {
			const r = await api.addDocumentFiles(target.id, [file], onProgress, signal);
			putDoc(r.document);
			addTarget = r.document;
			const skipped =
				r.skipped ??
				(r.document.skipped ?? []).filter((s) => !before.has(`${s.path}\u0000${s.reason}`));
			addResults = [
				...addResults,
				{ file: file.name, added: r.added.map((f) => f.archivePath ?? f.filename), skipped }
			];
			if (r.added.length) contentChanged(r.document);
			if (!r.added.length)
				return { error: skipped.length ? 'Nothing added — see below' : 'Nothing was added' };
		} catch (e) {
			return { error: errorMessage(e) };
		}
	}

	async function reprocess(d: EvalDocument) {
		reprocessing = d.id;
		try {
			const r = await api.reprocessDocument(d.id);
			putDoc(r.document);
			const n = r.added.length;
			const still = r.stillSkipped ? ` · ${r.stillSkipped} still skipped` : '';
			const msg = n
				? `${plural(n, 'file')} added to ${d.filename}${still}`
				: `No skipped files of ${d.filename} could be added${still}`;
			if (n) {
				toasts.success(msg);
				contentChanged(r.document);
			} else toasts.warning(msg);
		} catch (e) {
			toasts.danger(errorMessage(e));
		} finally {
			reprocessing = null;
		}
	}

	async function removeFile(d: EvalDocument, f: DocumentFile) {
		await dialogs.confirm(
			`Remove “${f.filename}” from “${d.filename}”? Judges will no longer see it, and this submission's grades become outdated.`,
			{
				title: 'Remove file',
				intent: 'danger',
				okLabel: 'Remove',
				onconfirm: async () => {
					const doc = await api.deleteDocumentFile(d.id, f.id);
					putDoc(doc);
					contentChanged(doc);
				}
			}
		);
	}

	async function regradeStale(d: EvalDocument) {
		regrading = d.id;
		try {
			const r = await api.grade(live.id, { documentIds: [d.id], onlyStale: true });
			toasts.success(
				`${r.queued} grading task${r.queued === 1 ? '' : 's'} queued for ${d.filename}`
			);
		} catch (e) {
			toasts.danger(errorMessage(e));
		} finally {
			regrading = null;
		}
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

	const pageAnchor = (fileId: string, p: number) => `pg-${fileId}-${p}`;

	// Deep link from evidence: ?view=<docId>&file=<fileId>&page=<n> opens the text viewer there.
	let deepLinked = false;
	$effect(() => {
		if (deepLinked) return;
		const q = page.url.searchParams;
		const id = q.get('view');
		if (!id) return;
		const d = live.documents.find((x) => x.id === id);
		if (!d) {
			if (!live.loading) deepLinked = true;
			return;
		}
		deepLinked = true;
		const fileId = q.get('file') ?? undefined;
		const p = Number(q.get('page')) || undefined;
		if (fileId) expanded.add(d.id);
		void view(d, fileId, p);
		// Drop the deep-link params so a reload doesn't reopen the viewer.
		void replaceState(resolve('/rubrics/[id]/documents', { id: live.id }), {});
	});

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

	/** The only file of a single-file submission (multi-file ones link each file in the expanded row). */
	function singleFile(d: EvalDocument): DocumentFile | undefined {
		const files = filesOf(d);
		return files.length === 1 ? files[0] : undefined;
	}

	/** PDF link for a single-file submission. */
	function singlePdfUrl(d: EvalDocument): string | undefined {
		const files = filesOf(d);
		if (files.length > 1) return undefined;
		if (files[0]?.kind === 'docx') return undefined;
		return files[0] ? api.documentFilePageUrl(d.id, files[0].id) : api.documentFileUrl(d.id);
	}

	function sourceLabel(d: EvalDocument) {
		if (d.source === 'zip') return { icon: 'archive', label: 'ZIP', title: 'Uploaded as a .zip' };
		const f = singleFile(d);
		if (f?.kind === 'docx')
			return { icon: 'file', label: 'DOCX', title: 'Uploaded as a Word (.docx) file' };
		return { icon: 'file', label: 'PDF', title: 'Uploaded as a PDF' };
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
		subtitle="Upload PDFs or Word (.docx) files, or a .zip of them. Text is extracted per page so judges can cite file and page."
	>
		<div class="upload">
			<FileUpload
				bind:files={uploads}
				accept={ACCEPT}
				multiple
				label="Submission files"
				hint="PDF, Word (.docx) or .zip"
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
						{ value: 'split', label: 'Split files into separate submissions' }
					]}
				/>
				<Text as="span" size="xs" tone="muted">
					{zipMode === 'single'
						? 'All PDF and Word files in a zip are evaluated together, in file-name order, as one submission.'
						: 'Every PDF or Word file in a zip becomes its own submission, graded on its own.'}
				</Text>
			</div>
		</div>
	</Panel>

	<Panel title="Submissions" subtitle={plural(docs.length, 'submission')}>
		{#if docs.length === 0}
			<EmptyState
				icon="file"
				title="No submissions yet"
				description="Upload PDFs or Word (.docx) files, or a .zip containing one submission's files. Each submission is graded against every leaf criterion by every enabled judge."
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
					{@const only = singleFile(d)}
					{@const src = sourceLabel(d)}
					{@const gs = gradeState(d)}
					{@const approx = files.some(approxPages)}
					<tr class:open>
						<td class="exp">
							<Button
								size="sm"
								variant="minimal"
								icon={open ? 'chevron-down' : 'chevron-right'}
								aria-label={`${open ? 'Hide' : 'Show'} files of ${d.filename}`}
								aria-expanded={open}
								aria-controls={`files-${d.id}`}
								onclick={() => toggle(d.id)}
							/>
						</td>
						<td>
							<div class="name">
								<span class="src" title={src.title}>
									<Icon name={src.icon} size={14} />
									<span class="srclabel">{src.label}</span>
								</span>
								<strong class="fname">{d.filename}</strong>
							</div>
							<div class="rowtags">
								{#if d.skipped?.length}
									<Tag size="sm" intent="warning" icon="warning" title={skippedSummary(d)}>
										{d.skipped.length} skipped
									</Tag>
								{/if}
								{#if gs.outdated && !gs.pending}
									<Tag
										size="sm"
										intent="warning"
										icon="history"
										title="Files changed since this submission was graded"
									>
										Grades outdated
									</Tag>
								{/if}
							</div>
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
						<td
							class="num"
							title={approx ? 'Includes approximate pages from Word files' : undefined}
						>
							{d.pageCount ? `${approx ? '~' : ''}${d.pageCount}` : '—'}
						</td>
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
										icon="file"
										aria-label={`Open ${d.filename} PDF in the viewer`}
										disabled={d.status !== 'ready'}
										onclick={() => viewer.show({ doc: d, fileId: only?.id })}
									/>
								{:else if only?.kind === 'docx'}
									<Button
										size="sm"
										variant="minimal"
										icon="download"
										aria-label={`Download ${only.filename}`}
										href={api.documentFilePageUrl(d.id, only.id)}
										download={only.filename}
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
									{#if gs.outdated && !gs.pending}
										<Callout
											intent="warning"
											icon="history"
											title="This submission's grades are now outdated"
										>
											Its files changed since it was graded. Regrade to bring its results up to
											date.
											{#snippet actions()}
												<Button
													size="sm"
													variant="tonal"
													intent="primary"
													icon="refresh"
													loading={regrading === d.id}
													onclick={() => regradeStale(d)}
												>
													Regrade this submission
												</Button>
											{/snippet}
										</Callout>
									{/if}
									{#if d.skipped?.length}
										<Callout intent="warning" title={`${skippedSummary(d)}`}>
											<ul class="skipped">
												{#each d.skipped as s (s.path + s.reason)}
													<li><code>{s.path}</code> — {s.reason}</li>
												{/each}
											</ul>
											{#if !d.hasSource}
												<Text as="p" size="xs" tone="muted" class="nosrc">{NO_SOURCE}</Text>
											{/if}
											{#snippet actions()}
												<Button
													size="sm"
													variant="tonal"
													icon="refresh"
													loading={reprocessing === d.id}
													disabled={!d.hasSource || d.status === 'processing'}
													disabledReason={!d.hasSource ? NO_SOURCE : undefined}
													onclick={() => reprocess(d)}
												>
													Reprocess skipped files
												</Button>
												{#if !d.hasSource}
													<Button
														size="sm"
														variant="minimal"
														icon="file-plus"
														onclick={() => openAdd(d)}
													>
														Add files
													</Button>
												{/if}
											{/snippet}
										</Callout>
									{/if}
									{#if files.length === 0}
										<Text size="sm" tone="muted">No files in this submission.</Text>
									{:else}
										<ol class="filelist" aria-label={`Files of ${d.filename}`}>
											{#each files as f, i (f.id)}
												{@const hint = pageBasisHint(f)}
												<li class="file">
													<span class="ord">{i + 1}</span>
													<div class="fmain">
														<span class="ftitle">
															<Tag
																size="sm"
																variant="outlined"
																intent={f.kind === 'docx' ? 'primary' : 'neutral'}
																title={f.kind === 'docx' ? 'Word document' : 'PDF document'}
															>
																{kindLabel(f)}
															</Tag>
															<span class="fname">{f.filename}</span>
															{#if hint}
																<Tag
																	size="sm"
																	intent={f.pageBasis === 'estimated' ? 'warning' : 'neutral'}
																	icon="info"
																	title={hint.tip}
																>
																	{hint.label}
																</Tag>
															{/if}
														</span>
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
														{approxPages(f) ? '~' : ''}{plural(f.pageCount, 'page')} · {fmtBytes(
															f.sizeBytes
														)}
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
														{#if f.kind === 'docx'}
															<Button
																size="sm"
																variant="minimal"
																icon="download"
																href={api.documentFilePageUrl(d.id, f.id)}
																download={f.filename}
																tooltip="Word files can't be shown in the browser — download to open in Word"
															>
																Download
															</Button>
														{:else}
															<Button
																size="sm"
																variant="minimal"
																icon="file"
																disabled={f.status !== 'ready'}
																onclick={() => viewer.show({ doc: d, fileId: f.id })}
															>
																Open PDF
															</Button>
															<Button
																size="sm"
																variant="minimal"
																icon="external-link"
																aria-label={`Open ${f.filename} in a new tab`}
																href={api.documentFilePageUrl(d.id, f.id)}
																target="_blank"
																rel="noopener"
															/>
														{/if}
														<Button
															size="sm"
															variant="minimal"
															intent="danger"
															icon="trash"
															aria-label={`Remove ${f.filename} from ${d.filename}`}
															disabled={files.length <= 1 || d.status === 'processing'}
															disabledReason={files.length <= 1
																? 'A submission needs at least one file — delete the submission instead'
																: undefined}
															onclick={() => removeFile(d, f)}
														/>
													</span>
												</li>
											{/each}
										</ol>
									{/if}
									<div class="subacts">
										<Button
											size="sm"
											variant="tonal"
											icon="file-plus"
											disabled={d.status === 'processing'}
											onclick={() => openAdd(d)}
										>
											Add files
										</Button>
									</div>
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
			description="These files have no extractable text (a PDF may be scanned images without a text layer)."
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

<Dialog
	bind:open={addOpen}
	title={addTarget ? `Add files to ${addTarget.filename}` : 'Add files'}
	size="md"
>
	<div class="addbody">
		<Text size="sm" tone="muted">
			PDF or Word (.docx) files, or a .zip of them. They're added after the submission's current
			files; files already in the submission are skipped.
		</Text>
		<FileUpload
			bind:files={addUploads}
			accept={ACCEPT}
			multiple
			label="Files to add"
			hint="PDF, Word (.docx) or .zip"
			upload={addUpload}
		/>
		{#each addResults as r, i (i)}
			<Callout
				intent={r.added.length ? (r.skipped.length ? 'warning' : 'success') : 'warning'}
				title={`${r.file}: ${plural(r.added.length, 'file')} added${r.skipped.length ? `, ${r.skipped.length} skipped` : ''}`}
			>
				{#if r.added.length}
					<ul class="skipped">
						{#each r.added as name, j (j)}<li>{name}</li>{/each}
					</ul>
				{/if}
				{#if r.skipped.length}
					<ul class="skipped">
						{#each r.skipped as s, j (j)}
							<li><code>{s.path}</code> — {s.reason}</li>
						{/each}
					</ul>
				{/if}
			</Callout>
		{/each}
	</div>
	{#snippet footer()}
		<Button variant="filled" onclick={() => (addOpen = false)}>Done</Button>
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
	.rowtags {
		display: flex;
		flex-wrap: wrap;
		gap: var(--tr-space-1);
	}
	.rowtags:empty {
		display: none;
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
	.ftitle {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-1);
		min-width: 0;
	}
	.subacts {
		display: flex;
		flex-wrap: wrap;
		gap: var(--tr-space-1);
	}
	.files :global(.nosrc) {
		margin: var(--tr-space-1) 0 0;
	}
	.addbody {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
	}
	.kind {
		font-size: var(--tr-text-xs);
		font-weight: 600;
		color: var(--tr-on-surface-variant);
	}
	:global(.approxnote) {
		margin-bottom: var(--tr-space-2);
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
		flex-wrap: wrap;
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
