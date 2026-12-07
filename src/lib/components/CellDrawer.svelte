<script lang="ts">
	import {
		Badge,
		Button,
		Callout,
		DescriptionList,
		Drawer,
		EmptyState,
		Icon,
		MenuButton,
		Panel,
		Tag,
		Text,
		Tooltip,
		toasts
	} from '@ruckc/truss-ui';
	import SafeMarkdown from './SafeMarkdown.svelte';
	import { evidenceSourceTag } from '#lib/client/integrity';
	import { isolate } from '#lib/client/bidi';
	import { api, errorMessage } from '#lib/client/api';
	import { queue } from '#lib/client/queue.svelte';
	import { gradeStaleReason } from '#lib/client/cells';
	import { fmtScore } from '#lib/client/criteria';
	import {
		evidenceFile,
		evidenceHref,
		evidenceLabel,
		filesOf,
		textViewerHref
	} from '#lib/client/documents';
	import type { RubricLive } from '#lib/client/live.svelte';
	import { inViewer, showEvidence, viewer } from '#lib/client/viewer.svelte';
	import { personaName, stanceIntent, stanceLabel } from '#lib/client/personas';
	import type { Criterion, EvalDocument, Grade } from '#lib/types';

	let {
		open = $bindable(false),
		live,
		documentId,
		criterionId,
		judgeId = null
	}: {
		open?: boolean;
		live: RubricLive;
		documentId: string | null;
		criterionId: string | null;
		/** Judge to scroll to and highlight when the drawer opens. */
		judgeId?: string | null;
	} = $props();

	let body = $state<HTMLDivElement>();
	// Scroll to the requested judge's grade once the drawer is open and rendered.
	$effect(() => {
		if (!open || !judgeId || !body) return;
		const el = body.querySelector<HTMLElement>(`[data-judge="${CSS.escape(judgeId)}"]`);
		if (!el) return;
		const t = setTimeout(() => el.scrollIntoView({ block: 'start', behavior: 'smooth' }), 60);
		return () => clearTimeout(t);
	});

	const doc = $derived<EvalDocument | undefined>(
		live.documents.find((d) => d.id === documentId) ??
			live.matrix?.documents.find((d) => d.id === documentId)
	);
	const criterion = $derived<Criterion | undefined>(
		live.matrix?.criteria.find((c) => c.id === criterionId) ??
			live.criteria.find((c) => c.id === criterionId)
	);
	const cell = $derived(documentId && criterionId ? live.cell(documentId, criterionId) : undefined);
	const grades = $derived(
		(cell?.grades ?? []).toSorted((a, b) =>
			live.judgeLabel(a.judgeId).localeCompare(live.judgeLabel(b.judgeId))
		)
	);

	let regrading = $state(false);

	async function regrade() {
		if (!documentId || !criterionId) return;
		regrading = true;
		try {
			const r = await api.grade(live.id, {
				documentIds: [documentId],
				criterionIds: [criterionId]
			});
			if (r.queued) queue.toastQueued(`Queued ${r.queued} regrade${r.queued === 1 ? '' : 's'}`);
			else if (!r.tooLarge.length) toasts.success('Nothing to regrade');
			queue.warnTooLarge(r.tooLarge);
		} catch (e) {
			toasts.danger(errorMessage(e));
		} finally {
			regrading = false;
		}
	}

	function measureFor(id: string) {
		return criterion?.measures.find((m) => m.id === id);
	}

	function judgeOf(id: string) {
		return live.matrix?.judges.find((j) => j.id === id) ?? live.judges.find((j) => j.id === id);
	}

	/** Why this judge's grade is outdated, or null when current. */
	function staleReason(g: Grade): string | null {
		return gradeStaleReason(g, criterion, judgeOf(g.judgeId), doc);
	}

	function subtitle(g: Grade) {
		const j = judgeOf(g.judgeId);
		const parts: string[] = [];
		if (j?.persona) parts.push(personaName(j.persona));
		if (g.status === 'done') {
			parts.push(`Score ${fmtScore(g.score, 2)}`);
			parts.push(
				`confidence ${g.confidence === null ? '—' : `${Math.round(g.confidence * 100)}%`}`
			);
			if (g.durationMs) parts.push(`${(g.durationMs / 1000).toFixed(1)} s`);
		}
		return parts.join(' · ') || undefined;
	}
</script>

<Drawer
	bind:open
	title={criterion && doc ? `${criterion.title} — ${isolate(doc.filename)}` : 'Grade details'}
	position="right"
	width="min(46rem, 96vw)"
>
	{#if !cell || grades.length === 0}
		<EmptyState
			icon="table"
			title="Not graded yet"
			description="Queue grading for this cell to see each judge's measure-by-measure reasoning."
		>
			{#snippet actions()}
				<Button variant="filled" intent="primary" icon="play" loading={regrading} onclick={regrade}>
					Grade this cell
				</Button>
			{/snippet}
		</EmptyState>
	{:else}
		<div class="stack" bind:this={body}>
			<div class="summary">
				<DescriptionList
					layout="inline"
					items={[
						{
							term: 'Mean score',
							description: `${fmtScore(cell.meanScore, 2)} / ${criterion?.scaleMax ?? '?'}`
						},
						{
							term: 'Normalized',
							description:
								cell.meanNormalized === null ? '—' : `${Math.round(cell.meanNormalized * 100)}%`
						},
						{
							term: 'Judge spread (σ)',
							description: cell.stdDevNormalized === null ? '—' : cell.stdDevNormalized.toFixed(2)
						}
					]}
				/>
				<div class="flags">
					{#if cell.pending}<Tag size="sm" intent="primary" icon="refresh">Pending</Tag>{/if}
					{#if cell.stale}<Tag size="sm" intent="warning" icon="history">Outdated</Tag>{/if}
					{#if cell.disagreement}<Tag size="sm" intent="danger" icon="warning">
							Judges disagree
						</Tag>{/if}
				</div>
			</div>

			{#each grades as g (g.id)}
				<div class="judge" data-judge={g.judgeId} data-focus={g.judgeId === judgeId || undefined}>
					<Panel title={live.judgeLabel(g.judgeId)} subtitle={subtitle(g)} collapsible>
						{#snippet actions()}
							{@const j = judgeOf(g.judgeId)}
							{@const reason = staleReason(g)}
							{#if j?.persona}
								<Tag
									size="sm"
									variant="outlined"
									intent={stanceIntent[j.persona.stance]}
									title={j.persona.role || undefined}
								>
									{stanceLabel(j.persona.stance)}
								</Tag>
							{/if}
							{#if reason}
								<Tag size="sm" intent="warning" icon="history" title={reason}>Outdated</Tag>
							{/if}
							<Badge
								status={g.status}
								statusMap={{
									queued: 'neutral',
									running: 'primary',
									done: 'success',
									error: 'danger'
								}}
								dot
							>
								{g.status}
							</Badge>
						{/snippet}
						<div class="grade">
							{#if g.error}
								{#if g.error === 'Cancelled'}
									<Callout intent="neutral" icon="ban" title="Cancelled">
										Grading was cancelled before this judge finished.
									</Callout>
								{:else}
									<Callout intent="danger" title="Grading error">{g.error}</Callout>
								{/if}
							{/if}
							{#if g.summary}
								<div class="md"><SafeMarkdown text={g.summary} headingOffset={3} /></div>
							{/if}
							{#each g.measureResults as mr (mr.measureId)}
								{@const m = measureFor(mr.measureId)}
								<section class="measure">
									<div class="mq">
										<span>{m?.question ?? 'Direct criterion score'}</span>
										<Tag
											size="sm"
											intent={m && mr.value >= m.maxValue
												? 'success'
												: mr.value === 0
													? 'danger'
													: 'warning'}
										>
											{mr.value}{m ? ` / ${m.maxValue}` : ''}
										</Tag>
									</div>
									{#if mr.rationale}
										<div class="md"><SafeMarkdown text={mr.rationale} headingOffset={3} /></div>
									{/if}
									{#if mr.evidence.length}
										<ul class="evidence">
											{#each mr.evidence as ev, i (i)}
												{@const href = evidenceHref(doc, ev)}
												{@const where = evidenceLabel(doc, ev)}
												{@const isDocx = evidenceFile(doc, ev.file)?.kind === 'docx'}
												{@const srcTag = evidenceSourceTag(ev.source)}
												<li>
													<blockquote class:suspect={!!srcTag}>{ev.quote}</blockquote>
													<div class="evmeta">
														{#if href}
															<!-- eslint-disable svelte/no-navigation-without-resolve -- API file URL, not an app route -->
															<!-- A plain click opens the in-app viewer; middle/ctrl-click opens the file in a new tab. -->
															<a
																class="evlink"
																{href}
																target="_blank"
																rel="noopener"
																title={`Show ${where} in the document viewer${isDocx ? ' (extracted text)' : ''} — Ctrl+click opens it in a new tab`}
																onclick={inViewer(() => doc && showEvidence(doc, ev))}
															>
																<Icon name="eye" size={12} />
																<span><bdi>{where}</bdi></span>
															</a>
															<!-- eslint-enable svelte/no-navigation-without-resolve -->
														{:else}
															<Tag size="sm" variant="outlined" icon="file">{where}</Tag>
														{/if}
														{#if srcTag}
															<Tooltip text={srcTag.tip}>
																<Tag size="sm" intent="danger" icon="warning" tabindex={0}>
																	{srcTag.label}
																</Tag>
															</Tooltip>
														{/if}
														{#if ev.verified}
															<Tag size="sm" intent="success" icon="success">Verified</Tag>
														{:else}
															<Tag size="sm" intent="warning" icon="warning">Unverified quote</Tag>
														{/if}
													</div>
												</li>
											{/each}
										</ul>
									{/if}
								</section>
							{/each}
							{#if g.status === 'done' && g.measureResults.length === 0 && !g.summary}
								<Text tone="muted" size="sm">No details recorded.</Text>
							{/if}
						</div>
					</Panel>
				</div>
			{/each}
		</div>
	{/if}
	{#snippet footer()}
		{#if doc}
			{@const files = filesOf(doc)}
			{#if files.length > 1}
				<MenuButton
					label="Open file"
					icon="eye"
					variant="minimal"
					items={files.map((f) => ({
						label: isolate(f.filename),
						description:
							f.kind === 'docx'
								? 'Word file: shows the extracted text'
								: f.archivePath
									? isolate(f.archivePath)
									: undefined,
						meta: `${f.pageBasis === 'estimated' ? '~' : ''}${f.pageCount} p.`,
						href:
							f.kind === 'docx' ? textViewerHref(doc, f.id) : api.documentFilePageUrl(doc.id, f.id),
						onselect: () => viewer.show({ doc, fileId: f.id })
					}))}
				/>
			{:else}
				<Button
					variant="minimal"
					icon="eye"
					onclick={() => viewer.show({ doc, fileId: files[0]?.id })}
				>
					{files[0]?.kind === 'docx' ? 'View file' : 'Open PDF'}
				</Button>
			{/if}
		{/if}
		<Button variant="filled" intent="primary" icon="refresh" loading={regrading} onclick={regrade}>
			Regrade this cell
		</Button>
	{/snippet}
</Drawer>

<style>
	.judge {
		border-radius: var(--tr-radius-md, 8px);
		scroll-margin-top: var(--tr-space-2);
	}
	.judge[data-focus] {
		box-shadow: 0 0 0 2px var(--tr-primary);
	}
	.stack {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
	}
	.summary {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		gap: var(--tr-space-2);
		align-items: center;
	}
	.flags {
		display: flex;
		gap: var(--tr-space-1);
	}
	.grade {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
	}
	.md {
		font-size: var(--tr-text-sm);
	}
	.measure {
		border-left: 2px solid var(--tr-outline-variant);
		padding-left: var(--tr-space-3);
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-1);
	}
	.mq {
		display: flex;
		justify-content: space-between;
		gap: var(--tr-space-2);
		font-weight: 600;
		font-size: var(--tr-text-sm);
	}
	.evidence {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
	}
	blockquote {
		margin: 0;
		padding: var(--tr-space-1) var(--tr-space-2);
		background: var(--tr-surface-container-low);
		border-left: 3px solid var(--tr-primary);
		font-size: var(--tr-text-sm);
		font-style: italic;
		white-space: pre-wrap;
		unicode-bidi: isolate;
	}
	blockquote.suspect {
		border-left-color: var(--tr-danger);
		background: var(--tr-danger-container);
		color: var(--tr-on-danger-container);
	}
	.evlink {
		display: inline-flex;
		align-items: center;
		gap: 0.25em;
		max-width: 100%;
		padding: 0 var(--tr-space-1);
		border: 1px solid var(--tr-outline-variant);
		border-radius: var(--tr-radius-sm);
		font-size: var(--tr-text-xs);
		color: var(--tr-primary);
		text-decoration: none;
	}
	.evlink span {
		overflow-wrap: anywhere;
	}
	.evlink:hover {
		background: var(--tr-surface-container);
		text-decoration: underline;
	}
	.evmeta {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-1);
		margin-top: var(--tr-space-1);
	}
</style>
