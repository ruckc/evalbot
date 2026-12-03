<script lang="ts">
	import '@ruckc/truss-chart/charts.css';
	import {
		Button,
		DateRangePicker,
		EmptyState,
		Page,
		Panel,
		RelativeTime,
		SegmentedControl,
		Select,
		Spinner,
		Stat,
		Switch,
		Table,
		Tag,
		Text,
		Tooltip,
		Icon,
		dialogs,
		toasts,
		type DateRange
	} from '@ruckc/truss-ui';
	import { BarChart } from '@ruckc/truss-chart';
	import { onDestroy, onMount, untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import {
		api,
		errorMessage,
		type ActivityFilters,
		type ActivityRequest,
		type ActivitySummary
	} from '#lib/client/api';
	import { ActivityStream } from '#lib/client/activity.svelte';
	import {
		PURPOSES,
		RANGES,
		STATUSES,
		compact,
		duration,
		exact,
		hasNarrowingFilters,
		lastDays,
		matchesFilters,
		parseQuery,
		percent,
		purposeIntent,
		purposeLabel,
		queryString,
		retriesText,
		statusIntent,
		statusLabel,
		toFilters,
		type ActivityQuery,
		type RangeKey
	} from '#lib/client/activity-format';
	import { isolate } from '#lib/client/bidi';
	import TokenCount from '#lib/components/activity/TokenCount.svelte';
	import UsageBreakdown from '#lib/components/activity/UsageBreakdown.svelte';
	import RequestDialog from '#lib/components/activity/RequestDialog.svelte';
	import PendingPanel from '#lib/components/activity/PendingPanel.svelte';
	import type { ActivityEvent, PublicJudgeConfig, PublicProviderConfig, Rubric } from '#lib/types';

	const PAGE_SIZE = 50;
	const SUMMARY_DEBOUNCE_MS = 1500;

	// ---------- filters (the URL is the source of truth) ----------

	const query = $derived(parseQuery(page.url.searchParams));
	const queryKey = $derived(queryString(query));

	/** The request shown in the details dialog (`?request=<id>`, so it survives reloads). */
	const selectedId = $derived(page.url.searchParams.get('request'));

	function navigate(q: ActivityQuery, requestId: string | null) {
		const base = queryString(q);
		const req = requestId ? `request=${encodeURIComponent(requestId)}` : '';
		const qs = [base, req].filter(Boolean).join('&');
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved path + query string
		void goto(`${resolve('/activity')}${qs ? `?${qs}` : ''}`, {
			replace: true,
			reset: false
		});
	}

	function setQuery(patch: Partial<ActivityQuery>) {
		navigate({ ...query, ...patch }, selectedId);
	}

	function setRequest(id: string | null) {
		navigate(query, id);
	}

	function resetFilters() {
		setQuery({ purpose: '', provider: '', judge: '', rubric: '', status: '', payloads: '' });
	}

	let providers = $state<PublicProviderConfig[]>([]);
	let judges = $state<PublicJudgeConfig[]>([]);
	let rubrics = $state<Rubric[]>([]);

	const purposeOptions = [{ value: '', label: 'All purposes' }, ...PURPOSES];
	const statusOptions = [{ value: '', label: 'Any status' }, ...STATUSES];
	const providerOptions = $derived([
		{ value: '', label: 'All providers' },
		...providers.map((p) => ({ value: p.id, label: p.label })),
		...(query.provider && !providers.some((p) => p.id === query.provider)
			? [{ value: query.provider, label: 'Removed provider' }]
			: [])
	]);
	const judgeOptions = $derived([
		{ value: '', label: 'All judges' },
		...judges.map((j) => ({ value: j.id, label: j.label })),
		...(query.judge && !judges.some((j) => j.id === query.judge)
			? [{ value: query.judge, label: 'Removed judge' }]
			: [])
	]);
	const rubricOptions = $derived([
		{ value: '', label: 'All rubrics' },
		...rubrics.map((r) => ({ value: r.id, label: r.name })),
		...(query.rubric && !rubrics.some((r) => r.id === query.rubric)
			? [{ value: query.rubric, label: 'Removed rubric' }]
			: [])
	]);
	const rubricName = (id: string) => rubrics.find((r) => r.id === id)?.name;

	let customRange = $derived<DateRange>({
		start: query.from || undefined,
		end: query.to || undefined
	});
	$effect(() => {
		const { start = '', end = '' } = customRange;
		untrack(() => {
			if (query.range === 'custom' && (start !== query.from || end !== query.to) && start && end) {
				setQuery({ from: start, to: end });
			}
		});
	});

	function pickRange(v: string) {
		const range = v as RangeKey;
		if (range === 'custom' && !query.from) {
			setQuery({ range, ...lastDays(7) });
		} else {
			setQuery({ range });
		}
	}

	// ---------- data ----------

	let filters = $state<ActivityFilters>({});
	let rows = $state<ActivityRequest[]>([]);
	/** Live arrivals held back while the user is scrolled down or has loaded more pages. */
	let pending = $state<ActivityRequest[]>([]);
	let nextCursor = $state<string | null>(null);
	let pagesLoaded = $state(0);
	let summary = $state<ActivitySummary | null>(null);
	let loading = $state(true);
	let loadingMore = $state(false);
	let loadError = $state<string | null>(null);
	let scrolled = $state(false);
	let generation = 0;

	/** Live events that arrive while a (re)load is in flight are replayed once it lands. */
	let loadingFresh = false;
	let buffered: ActivityEvent[] = [];

	async function load() {
		const gen = ++generation;
		loadingFresh = true;
		buffered = [];
		const f = toFilters(query);
		filters = f;
		loading = rows.length === 0;
		loadError = null;
		try {
			const [pageRes, sum] = await Promise.all([
				api.listActivity(f, { limit: PAGE_SIZE }),
				api.activitySummary(f)
			]);
			if (gen !== generation) return;
			rows = pageRes.requests;
			nextCursor = pageRes.nextCursor;
			pagesLoaded = 1;
			pending = [];
			summary = sum;
		} catch (e) {
			if (gen !== generation) return;
			loadError = errorMessage(e);
		} finally {
			if (gen === generation) {
				loading = false;
				loadingFresh = false;
				const replay = buffered;
				buffered = [];
				for (const ev of replay) applyEvent(ev);
			}
		}
	}

	async function loadMore() {
		if (!nextCursor || loadingMore) return;
		loadingMore = true;
		const gen = generation;
		try {
			const res = await api.listActivity(filters, { limit: PAGE_SIZE, before: nextCursor });
			if (gen !== generation) return;
			const seen = new Set(rows.map((r) => r.id));
			rows = [...rows, ...res.requests.filter((r) => !seen.has(r.id))];
			nextCursor = res.nextCursor;
			pagesLoaded += 1;
		} catch (e) {
			toasts.danger(`Could not load more requests: ${errorMessage(e)}`);
		} finally {
			loadingMore = false;
		}
	}

	let summaryTimer: ReturnType<typeof setTimeout> | null = null;
	function scheduleSummary() {
		if (summaryTimer) clearTimeout(summaryTimer);
		summaryTimer = setTimeout(() => {
			summaryTimer = null;
			const gen = generation;
			api
				.activitySummary(filters)
				.then((s) => {
					if (gen === generation) summary = s;
				})
				.catch((e: unknown) => console.warn('activity summary refresh failed', e));
		}, SUMMARY_DEBOUNCE_MS);
	}

	$effect(() => {
		void queryKey;
		untrack(() => void load());
	});

	// ---------- live ----------

	/** The table's own scroll region (found from its first scroll event). */
	let scrollEl: HTMLElement | null = null;
	const holdBack = $derived(scrolled || pagesLoaded > 1);

	function applyEvent(e: ActivityEvent) {
		if (e.type !== 'request') return; // queue changes are handled by the Pending panel
		if (loadingFresh) {
			buffered.push(e);
			return;
		}
		if (e.type !== 'request') return;
		const r = e.request as ActivityRequest;
		const merge = (old: ActivityRequest) => ({
			...r,
			rubricName: r.rubricName ?? old.rubricName,
			documentName: r.documentName ?? old.documentName,
			criterionTitle: r.criterionTitle ?? old.criterionTitle
		});
		if (r.id === extra?.id) extra = merge(extra);
		const matches = matchesFilters(r, filters);
		const i = rows.findIndex((x) => x.id === r.id);
		if (i !== -1) {
			// Rows already shown stay put (a status filter would otherwise make them vanish mid-read).
			rows[i] = merge(rows[i]);
		} else {
			const j = pending.findIndex((x) => x.id === r.id);
			if (j !== -1) pending[j] = merge(pending[j]);
			else if (matches) {
				if (holdBack) pending = [r, ...pending];
				else rows = [r, ...rows];
			}
		}
		if (matches || i !== -1) scheduleSummary();
	}

	function showPending() {
		const seen = new Set(rows.map((r) => r.id));
		rows = [...pending.filter((r) => !seen.has(r.id)), ...rows];
		pending = [];
		scrollEl?.scrollTo({ top: 0, behavior: 'smooth' });
		scrolled = false;
	}

	function onTableScroll(e: Event) {
		const t = e.target as HTMLElement;
		scrollEl = t;
		scrolled = t.scrollTop > 8;
		if (!scrolled && pagesLoaded <= 1 && pending.length) showPending();
	}

	const stream = new ActivityStream(applyEvent, () => void load());

	onMount(() => {
		stream.start();
		void Promise.all([
			api.listProviders().catch(() => []),
			api.listJudges().catch(() => []),
			api.listRubrics().catch(() => [])
		]).then(([p, j, r]) => {
			providers = p;
			judges = j;
			rubrics = r;
		});
	});
	onDestroy(() => {
		stream.stop();
		if (summaryTimer) clearTimeout(summaryTimer);
	});

	// ---------- actions ----------

	async function clearLog() {
		const ok = await dialogs.confirm(
			'Delete every logged LLM request, including token counts? Grades, rubrics and settings are not affected. This cannot be undone.',
			{ title: 'Clear activity log', intent: 'danger', okLabel: 'Clear log' }
		);
		if (!ok) return;
		try {
			await api.clearActivity();
			rows = [];
			pending = [];
			nextCursor = null;
			toasts.success('Activity log cleared');
			await load();
		} catch (e) {
			toasts.danger(`Could not clear the log: ${errorMessage(e)}`);
		}
	}

	// ---------- request details dialog ----------

	/** The open request when it isn't among the loaded rows (deep link, filtered out, older page). */
	let extra = $state<ActivityRequest | null>(null);
	const selectedIndex = $derived(selectedId ? rows.findIndex((r) => r.id === selectedId) : -1);
	const selected = $derived(
		selectedIndex !== -1 ? rows[selectedIndex] : extra?.id === selectedId ? extra : null
	);

	$effect(() => {
		const id = selectedId;
		const missing = !!id && !loading && selectedIndex === -1;
		untrack(() => {
			if (!missing || !id || extra?.id === id) return;
			api
				.getActivityRequest(id)
				.then((r) => {
					if (selectedId === id) extra = r;
				})
				.catch((e: unknown) => {
					if (selectedId !== id) return;
					toasts.danger(`Could not open the request: ${errorMessage(e)}`);
					setRequest(null);
				});
		});
	});

	function openRow(r: ActivityRequest, e?: Event) {
		if (e && (e.target as HTMLElement).closest('a, button')) return;
		setRequest(r.id);
	}

	const dialogOpen = {
		get open() {
			return !!selectedId;
		},
		set open(v: boolean) {
			if (!v && selectedId) setRequest(null);
		}
	};
	const prevRow = $derived(selectedIndex > 0 ? rows[selectedIndex - 1] : null);
	const nextRow = $derived(
		selectedIndex !== -1 && selectedIndex < rows.length - 1 ? rows[selectedIndex + 1] : null
	);
	const positionText = $derived(
		selectedIndex !== -1
			? `${selectedIndex + 1} of ${rows.length}${nextCursor ? '+' : ''}`
			: undefined
	);

	// ---------- derived display ----------

	const totals = $derived(summary?.totals);
	const isEmptyLog = $derived(
		!loading &&
			!loadError &&
			rows.length === 0 &&
			pending.length === 0 &&
			query.range === 'all' &&
			!hasNarrowingFilters(query)
	);

	const providerRows = $derived(
		(summary?.byProvider ?? []).map((p) => ({ ...p, key: `${p.providerId ?? ''}|${p.model}` }))
	);
	const judgeRows = $derived(
		(summary?.byJudge ?? []).map((j) => ({ ...j, key: j.judgeId ?? '∅' }))
	);
	const purposeRows = $derived((summary?.byPurpose ?? []).map((p) => ({ ...p, key: p.purpose })));

	const dayFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
	const days = $derived((summary?.byDay ?? []).toSorted((a, b) => a.day.localeCompare(b.day)));
	const showChart = $derived(days.length >= 2);
	const chartCategories = $derived(
		days.map((d) => {
			const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d.day);
			return m ? dayFmt.format(new Date(+m[1], +m[2] - 1, +m[3])) : d.day;
		})
	);
	const chartSeries = $derived([
		{
			name: 'Uncached input',
			values: days.map((d) => Math.max(0, d.inputTokens - d.cachedInputTokens))
		},
		{ name: 'Cached input', values: days.map((d) => d.cachedInputTokens) },
		{ name: 'Output', values: days.map((d) => d.outputTokens) }
	]);

	function contextParts(r: ActivityRequest): string[] {
		const parts: string[] = [];
		if (r.rubricId) parts.push(r.rubricName ?? rubricName(r.rubricId) ?? 'Rubric');
		if (r.documentId) parts.push(r.documentName ? isolate(r.documentName) : 'Submission');
		if (r.criterionId) parts.push(r.criterionTitle ?? 'Criterion');
		return parts;
	}
</script>

{#snippet filtersBar()}
	<div class="filters" role="group" aria-label="Filters">
		<div class="range">
			<SegmentedControl
				label="Time range"
				size="sm"
				options={RANGES.map((r) => ({ value: r.value, label: r.label, ariaLabel: r.ariaLabel }))}
				value={query.range}
				onchange={pickRange}
			/>
			{#if query.range === 'custom'}
				<div class="picker">
					<DateRangePicker label="Custom range" bind:value={customRange} presets />
				</div>
			{/if}
		</div>
		<Select
			label="Purpose"
			size="sm"
			options={purposeOptions}
			value={query.purpose}
			onchange={(v) => setQuery({ purpose: v })}
			fieldClass="filter"
		/>
		<Select
			label="Provider"
			size="sm"
			options={providerOptions}
			value={query.provider}
			onchange={(v) => setQuery({ provider: v })}
			fieldClass="filter"
		/>
		<Select
			label="Judge"
			size="sm"
			searchable={judgeOptions.length > 10}
			options={judgeOptions}
			value={query.judge}
			onchange={(v) => setQuery({ judge: v })}
			fieldClass="filter"
		/>
		<Select
			label="Rubric"
			size="sm"
			searchable={rubricOptions.length > 10}
			options={rubricOptions}
			value={query.rubric}
			onchange={(v) => setQuery({ rubric: v })}
			fieldClass="filter"
		/>
		<Select
			label="Status"
			size="sm"
			options={statusOptions}
			value={query.status}
			onchange={(v) => setQuery({ status: v })}
			fieldClass="filter"
		/>
		<div class="switch">
			<Switch
				label="Has raw exchanges"
				checked={query.payloads === '1'}
				onchange={(v) => setQuery({ payloads: v ? '1' : '' })}
			/>
		</div>
		{#if hasNarrowingFilters(query)}
			<Button variant="minimal" size="sm" icon="cross" onclick={resetFilters}>Reset</Button>
		{/if}
	</div>
{/snippet}

<Page
	title="Activity"
	subtitle="Every LLM request EvalBot makes, with timing, retries and token usage"
>
	{#snippet meta()}
		{#if stream.connected}
			<Tag size="sm" intent="success" variant="outlined">Live</Tag>
		{:else}
			<Tag size="sm" intent="warning" variant="outlined">Reconnecting…</Tag>
		{/if}
	{/snippet}
	{#snippet actions()}
		<Button
			variant="outlined"
			intent="danger"
			icon="trash"
			collapseLabelBelow={640}
			onclick={clearLog}
		>
			Clear log
		</Button>
	{/snippet}

	{@render filtersBar()}

	<div class="pending">
		<PendingPanel
			rubricId={query.rubric}
			{rubricName}
			onopenrequest={(id: string) => setRequest(id)}
		/>
	</div>

	{#if loading}
		<div class="center"><Spinner label="Loading activity" /></div>
	{:else if loadError}
		<EmptyState
			intent="danger"
			icon="error"
			title="Could not load activity"
			description={loadError}
		>
			{#snippet actions()}<Button icon="refresh" onclick={load}>Retry</Button>{/snippet}
		</EmptyState>
	{:else if isEmptyLog}
		<EmptyState
			icon="chart"
			title="No LLM requests yet"
			description="Every call EvalBot makes to a model is logged here: grading, compiling criteria into measures, assistant chat and provider connection tests. Each entry records the provider, model and judge, the rubric, submission and criterion it was for, its duration, retries and errors, and the token usage the provider reports (input, cached, output and reasoning). Raw prompts and responses are kept only for the requests chosen under Settings → Diagnostics (by default, failed or retried ones)."
		/>
	{:else}
		<div class="stack">
			{#if totals}
				<div class="stats" aria-label="Totals">
					<div class="tile">
						<Stat
							label={totals.cancelled ? `Requests · ${totals.cancelled} cancelled` : 'Requests'}
						>
							{#snippet value()}<TokenCount value={totals.requests} unit="requests" />{/snippet}
						</Stat>
					</div>
					<div class="tile" class:bad={totals.errors > 0}>
						<Stat label={`Errors · ${percent(totals.errors, totals.requests)} error rate`}>
							{#snippet value()}<TokenCount value={totals.errors} unit="errors" />{/snippet}
						</Stat>
					</div>
					<div class="tile">
						<Stat
							label={`Input tokens · ${percent(totals.cachedInputTokens, totals.inputTokens)} cached`}
						>
							{#snippet value()}<TokenCount value={totals.inputTokens} unit="tokens" />{/snippet}
						</Stat>
					</div>
					<div class="tile">
						<Stat label="Output tokens">
							{#snippet value()}<TokenCount value={totals.outputTokens} unit="tokens" />{/snippet}
						</Stat>
					</div>
					{#if totals.reasoningTokens > 0}
						<div class="tile">
							<Stat label="Reasoning tokens">
								{#snippet value()}<TokenCount
										value={totals.reasoningTokens}
										unit="tokens"
									/>{/snippet}
							</Stat>
						</div>
					{/if}
					<div class="tile">
						<Stat label="Total request time">
							{#snippet value()}
								<Tooltip text={`${exact(totals.durationMs)} ms across all requests`}>
									<span class="num">{duration(totals.durationMs)}</span>
								</Tooltip>
							{/snippet}
						</Stat>
					</div>
				</div>

				<div class="breakdowns">
					{#if showChart}
						<Panel title="Tokens per day">
							<BarChart
								categories={chartCategories}
								series={chartSeries}
								stacked
								height={200}
								yFormat={compact}
								labels={{ name: 'Tokens per day' }}
							/>
						</Panel>
					{/if}
					<Panel title="By provider and model">
						<UsageBreakdown
							rows={providerRows}
							heading="Provider · model"
							caption="Usage by provider and model"
						>
							{#snippet name(r)}
								{@const p = r as (typeof providerRows)[number]}
								<span class="strong">{p.providerLabel}</span>
								{#if p.model}<span class="muted">· {p.model}</span>{/if}
							{/snippet}
						</UsageBreakdown>
					</Panel>
					<Panel title="By judge">
						<UsageBreakdown rows={judgeRows} heading="Judge" caption="Usage by judge">
							{#snippet name(r)}
								{@const j = r as (typeof judgeRows)[number]}
								{#if j.judgeId}
									<span class="strong">{j.judgeLabel ?? 'Removed judge'}</span>
								{:else}
									<span class="muted">No judge (assistant, provider tests)</span>
								{/if}
							{/snippet}
						</UsageBreakdown>
					</Panel>
					<Panel title="By purpose">
						<UsageBreakdown rows={purposeRows} heading="Purpose" caption="Usage by purpose">
							{#snippet name(r)}
								{@const p = r as (typeof purposeRows)[number]}
								<Tag size="sm" intent={purposeIntent(p.purpose)}>{purposeLabel(p.purpose)}</Tag>
							{/snippet}
						</UsageBreakdown>
					</Panel>
				</div>
			{/if}

			<Panel title="Requests">
				{#snippet actions()}
					<Text tone="muted" size="sm">
						{rows.length}{nextCursor ? '+' : ''} shown · newest first
					</Text>
				{/snippet}
				{#if rows.length === 0 && pending.length === 0}
					<EmptyState
						icon="filter"
						title="No requests match"
						description="Nothing was logged in this time range with these filters."
					>
						{#snippet actions()}
							{#if hasNarrowingFilters(query)}
								<Button icon="cross" onclick={resetFilters}>Reset filters</Button>
							{/if}
							{#if query.range !== 'all'}
								<Button variant="outlined" onclick={() => setQuery({ range: 'all' })}>
									Show all time
								</Button>
							{/if}
						{/snippet}
					</EmptyState>
				{:else}
					<div class="requests" onscrollcapture={onTableScroll}>
						{#if pending.length}
							<div class="pill-row">
								<Button
									size="sm"
									variant="filled"
									intent="primary"
									icon="arrow-up"
									onclick={showPending}
								>
									{pending.length} new
								</Button>
							</div>
						{/if}
						<Table
							dense
							hover
							stickyHeader
							maxHeight="min(70vh, 48rem)"
							aria-label="LLM requests"
							columns={[
								{ header: 'Time', width: '8.5rem' },
								'Purpose',
								'Provider · model',
								'Judge',
								'Context',
								'Status · HTTP',
								{ header: 'Raw', width: '3rem', align: 'center' },
								{ header: 'Duration', align: 'end' },
								'Retries',
								{ header: 'Input', align: 'end' },
								{ header: 'Cached', align: 'end' },
								{ header: 'Output', align: 'end' }
							]}
						>
							{#each rows as r (r.id)}
								{@const ctx = contextParts(r)}
								<tr class="row" class:selected={selectedId === r.id} onclick={(e) => openRow(r, e)}>
									<td class="nowrap">
										<button
											class="open"
											type="button"
											aria-label={`Open details of this ${purposeLabel(r.purpose).toLowerCase()} request`}
											onclick={() => openRow(r)}
										>
											<RelativeTime value={r.startedAt} live />
										</button>
									</td>
									<td>
										<Tag size="sm" intent={purposeIntent(r.purpose)}>{purposeLabel(r.purpose)}</Tag>
									</td>
									<td>
										<span
											class="clip wide"
											title={r.model ? `${r.providerLabel} · ${r.model}` : r.providerLabel}
										>
											<span class="strong">{r.providerLabel}</span>
											{#if r.model}<span class="muted">· {r.model}</span>{/if}
										</span>
									</td>
									<td>
										<span class="clip" title={r.judgeLabel ?? undefined}>
											{r.judgeLabel ?? '—'}
										</span>
									</td>
									<td>
										{#if ctx.length && r.rubricId}
											<a
												class="clip ctx"
												title={ctx.join(' › ')}
												href={resolve('/rubrics/[id]/submissions', { id: r.rubricId })}
											>
												{ctx.join(' › ')}
											</a>
										{:else}
											<span class="muted">—</span>
										{/if}
									</td>
									<td class="nowrap">
										{#if r.status === 'running'}
											<Tag size="sm" intent="primary">
												{#snippet iconSnippet()}<Spinner size={10} />{/snippet}
												Running
											</Tag>
										{:else if r.status === 'error' && r.error}
											<Tooltip text={r.error.length > 240 ? `${r.error.slice(0, 240)}…` : r.error}>
												<Tag size="sm" intent="danger">Error</Tag>
											</Tooltip>
										{:else}
											<Tag size="sm" intent={statusIntent(r.status)}>{statusLabel(r.status)}</Tag>
										{/if}
										{#if r.httpStatus !== null}
											<span class="muted http">{r.httpStatus}</span>
										{/if}
									</td>
									<td class="raw">
										{#if r.payloadCount > 0}
											<Tooltip
												text={`Raw request/response captured (${r.payloadCount} attempt${r.payloadCount === 1 ? '' : 's'})`}
											>
												<span
													class="raw-icon"
													role="img"
													aria-label={`Raw request/response captured (${r.payloadCount} attempt${r.payloadCount === 1 ? '' : 's'})`}
												>
													<Icon name="code" size={16} />
													{#if r.payloadCount > 1}<span class="raw-n">{r.payloadCount}</span>{/if}
												</span>
											</Tooltip>
										{/if}
									</td>
									<td class="n">{duration(r.durationMs)}</td>
									<td class="nowrap" class:warn={r.retries > 0}>{retriesText(r)}</td>
									<td class="n"><TokenCount value={r.usage.inputTokens} unit="tokens" /></td>
									<td class="n"><TokenCount value={r.usage.cachedInputTokens} unit="tokens" /></td>
									<td class="n"><TokenCount value={r.usage.outputTokens} unit="tokens" /></td>
								</tr>
							{/each}
						</Table>
					</div>
					{#if nextCursor}
						<div class="more">
							<Button variant="outlined" loading={loadingMore} onclick={loadMore}>Load more</Button>
						</div>
					{/if}
				{/if}
			</Panel>
		</div>
	{/if}
</Page>

<RequestDialog
	bind:open={dialogOpen.open}
	request={selected}
	{rubricName}
	position={positionText}
	onprev={prevRow ? () => setRequest(prevRow.id) : undefined}
	onnext={nextRow ? () => setRequest(nextRow.id) : undefined}
/>

<style>
	.pending {
		margin-bottom: var(--tr-space-4);
		min-width: 0;
	}
	.center {
		display: flex;
		justify-content: center;
		padding: var(--tr-space-8);
	}
	.stack {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-4);
		min-width: 0;
	}
	.filters {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-end;
		gap: var(--tr-space-3);
		min-width: 0;
		margin-bottom: var(--tr-space-4);
	}
	.range {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-end;
		gap: var(--tr-space-3);
		max-width: 100%;
	}
	.picker {
		width: min(100%, 18rem);
	}
	.filters :global(.filter) {
		width: 11rem;
		max-width: 100%;
	}
	@media (max-width: 640px) {
		.filters :global(.filter) {
			width: calc(50% - var(--tr-space-3) / 2);
		}
	}
	.stats {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr));
		gap: var(--tr-space-3);
	}
	.tile {
		padding: var(--tr-space-3) var(--tr-space-4);
		border: 1px solid var(--tr-outline-variant);
		border-radius: var(--tr-radius-md);
		background: var(--tr-surface-container-low);
		min-width: 0;
	}
	.tile.bad {
		border-color: var(--tr-danger);
	}
	.breakdowns {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--tr-space-4);
	}
	@media (min-width: 1200px) {
		.breakdowns {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
	.breakdowns > :global(*) {
		min-width: 0;
	}
	.requests {
		position: relative;
		min-width: 0;
	}
	.pill-row {
		position: sticky;
		top: 0;
		display: flex;
		justify-content: center;
		margin-bottom: var(--tr-space-2);
	}
	.row {
		cursor: pointer;
	}
	.row.selected {
		background: var(--tr-primary-container);
	}
	.open {
		all: unset;
		cursor: pointer;
		white-space: nowrap;
		border-radius: var(--tr-radius-sm);
	}
	.open:focus-visible {
		outline: 2px solid var(--tr-primary);
		outline-offset: 2px;
	}
	.switch {
		display: flex;
		align-items: center;
		min-height: 2rem;
	}
	.raw {
		text-align: center;
	}
	.raw-icon {
		display: inline-flex;
		align-items: center;
		gap: 2px;
		color: var(--tr-primary-text);
	}
	.raw-n {
		font-size: var(--tr-text-xs);
		font-variant-numeric: tabular-nums;
	}
	.n {
		text-align: end;
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
	.nowrap {
		white-space: nowrap;
	}
	.clip {
		display: block;
		max-width: 9rem;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.clip.wide {
		max-width: 13rem;
	}
	a.ctx {
		max-width: 16rem;
		color: var(--tr-primary-text);
		text-decoration: none;
	}
	a.ctx:hover {
		text-decoration: underline;
	}
	.strong {
		font-weight: 600;
	}
	.muted {
		color: var(--tr-on-surface-variant);
	}
	.warn {
		color: var(--tr-warning-text);
	}
	.http {
		margin-inline-start: var(--tr-space-1);
		font-size: var(--tr-text-sm);
		font-variant-numeric: tabular-nums;
	}
	.num {
		font-variant-numeric: tabular-nums;
	}
	.more {
		display: flex;
		justify-content: center;
		padding-top: var(--tr-space-3);
	}
</style>
