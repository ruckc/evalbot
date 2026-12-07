<script lang="ts">
	import {
		Button,
		Callout,
		Cluster,
		EmptyState,
		Masonry,
		MenuButton,
		NumberInput,
		Page,
		Panel,
		ProgressBar,
		SegmentedControl,
		Select,
		Spinner,
		Stepper,
		Switch,
		Table,
		Tag,
		Text,
		Textarea,
		Tooltip,
		dialogs,
		toasts
	} from '@ruckc/truss-ui';
	import type { Snippet } from 'svelte';
	import InlineName from '#lib/components/InlineName.svelte';
	import FoldSection from '#lib/components/settings/FoldSection.svelte';
	import IntegrityPanel from '#lib/components/settings/IntegrityPanel.svelte';
	import { Fold } from '#lib/components/settings/fold.svelte';
	import JudgeDialog from '#lib/components/JudgeDialog.svelte';
	import ModelPicker from '#lib/components/ModelPicker.svelte';
	import ProviderDialog from '#lib/components/ProviderDialog.svelte';
	import { api, errorMessage, type PayloadStats } from '#lib/client/api';
	import { bytes } from '#lib/client/payloads';
	import { personaName, stanceIntent, stanceLabel } from '#lib/client/personas';
	import {
		formatContext,
		kindLabel,
		modelName,
		structuredOutputOptions,
		structuredOutputTag
	} from '#lib/client/providers';
	import { ASSISTANT_PROMPT_PRESETS, DEFAULT_ASSISTANT, assistantPreset } from '#lib/assistant';
	import { resolve } from '$app/paths';
	import { purposeLabel } from '#lib/client/activity-format';
	import type {
		AppSettings,
		AssistantConfig,
		CaptureDecision,
		CaptureSelfTestReport,
		DiagnosticsSettings,
		PublicJudgeConfig,
		PublicProviderConfig
	} from '#lib/types';

	let providers = $state<PublicProviderConfig[]>([]);
	let judges = $state<PublicJudgeConfig[]>([]);
	let settings = $state<AppSettings | null>(null);
	let loading = $state(true);
	let loadError = $state<string | null>(null);

	// Dialogs
	let providerDialogOpen = $state(false);
	let editingProvider = $state<PublicProviderConfig | undefined>(undefined);
	let pickerOpen = $state(false);
	let pickerProvider = $state<PublicProviderConfig | undefined>(undefined);
	let judgeDialogOpen = $state(false);
	let editingJudge = $state<PublicJudgeConfig | undefined>(undefined);

	let connecting = $state<Record<string, boolean>>({});

	// Assistant draft (saved separately from the grading settings)
	let aProviderId = $state<string | null>(null);
	let aModel = $state<string | null>(null);
	let aTemperature = $state<number | null>(DEFAULT_ASSISTANT.temperature);
	let aPresetId = $state<string | null>(DEFAULT_ASSISTANT.promptPresetId);
	let aPrompt = $state(DEFAULT_ASSISTANT.systemPrompt);
	let savingAssistant = $state(false);

	// Grading draft
	let globalConcurrency = $state<number | null>(4);
	let disagreementThreshold = $state<number | null>(0.15);
	let maxOutputTokens = $state<number | null>(16000);
	let requestTimeoutMinutes = $state<number | null>(15);
	// The report model (writes the summary report's per-criterion syntheses).
	let rProviderId = $state<string | null>(null);
	let rModel = $state<string | null>(null);
	let savingSettings = $state(false);

	// Diagnostics draft
	const DEFAULT_DIAGNOSTICS: DiagnosticsSettings = {
		capturePayloads: 'failures',
		maxPayloadMB: 500
	};
	let dCapture = $state<string>(DEFAULT_DIAGNOSTICS.capturePayloads);
	let dMaxMB = $state<number | null>(DEFAULT_DIAGNOSTICS.maxPayloadMB);
	let savingDiagnostics = $state(false);
	let purging = $state(false);
	let payloadStats = $state<PayloadStats | null>(null);
	let statsError = $state<string | null>(null);

	async function loadStats() {
		try {
			payloadStats = await api.payloadStats();
			statsError = null;
		} catch (e) {
			statsError = errorMessage(e);
		}
	}

	// Capture self-test + recent capture decisions (in-memory on the server)
	let stProviderId = $state<string | null>(null);
	let stRunning = $state(false);
	let stReport = $state<CaptureSelfTestReport | null>(null);
	let decisions = $state<CaptureDecision[]>([]);
	let decisionsError = $state<string | null>(null);

	async function loadDecisions() {
		try {
			decisions = (await api.captureLog()).slice(0, 20);
			decisionsError = null;
		} catch (e) {
			decisionsError = errorMessage(e);
		}
	}

	async function runSelfTest() {
		if (!stProviderId) return;
		stRunning = true;
		stReport = null;
		try {
			stReport = await api.captureSelfTest(stProviderId);
			void loadStats();
		} catch (e) {
			toasts.danger(errorMessage(e));
		} finally {
			stRunning = false;
			void loadDecisions();
		}
	}

	const DECISION_TAG: Record<
		CaptureDecision['decision'],
		{ label: string; intent: 'success' | 'neutral' | 'warning' | 'danger' }
	> = {
		stored: { label: 'Stored', intent: 'success' },
		'dropped-off': { label: 'Capture off', intent: 'neutral' },
		'dropped-rule': { label: 'Not kept', intent: 'neutral' },
		'no-exchanges': { label: 'No exchange', intent: 'warning' },
		error: { label: 'Error', intent: 'danger' }
	};

	function timeOf(iso: string): string {
		const d = new Date(iso);
		return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString();
	}

	async function load() {
		void loadStats();
		void loadDecisions();
		loading = true;
		loadError = null;
		try {
			const [p, j, s] = await Promise.all([
				api.listProviders(),
				api.listJudges(),
				api.getSettings()
			]);
			providers = p;
			judges = j;
			setSettings(s);
		} catch (e) {
			loadError = errorMessage(e);
		} finally {
			loading = false;
		}
	}
	void load();

	async function reloadLists() {
		try {
			[providers, judges] = await Promise.all([api.listProviders(), api.listJudges()]);
		} catch (e) {
			toasts.danger(errorMessage(e));
		}
	}

	/** The saved assistant config (defaults if the server has none yet). */
	const savedAssistant = $derived<AssistantConfig>(settings?.assistant ?? DEFAULT_ASSISTANT);

	/** Each panel's draft is reset on its own save, so saving one keeps unsaved edits in the other. */
	function setSettings(
		s: AppSettings,
		which: 'all' | 'assistant' | 'grading' | 'diagnostics' = 'all'
	) {
		settings = s;
		if (which === 'all' || which === 'diagnostics') {
			const d = { ...DEFAULT_DIAGNOSTICS, ...s.diagnostics };
			dCapture = d.capturePayloads;
			dMaxMB = d.maxPayloadMB;
		}
		if (which === 'diagnostics') return;
		if (which !== 'grading') {
			const a = s.assistant ?? DEFAULT_ASSISTANT;
			aProviderId = a.providerId;
			aModel = a.model;
			aTemperature = a.temperature;
			aPresetId = a.promptPresetId;
			aPrompt = a.systemPrompt;
		}
		if (which !== 'assistant') {
			globalConcurrency = s.globalConcurrency;
			disagreementThreshold = s.disagreementThreshold;
			maxOutputTokens = s.grading.maxOutputTokens;
			requestTimeoutMinutes = s.grading.requestTimeoutMinutes;
			rProviderId = s.report.providerId;
			rModel = s.report.model;
		}
	}

	const settingsDirty = $derived(
		!!settings &&
			(globalConcurrency !== settings.globalConcurrency ||
				disagreementThreshold !== settings.disagreementThreshold ||
				maxOutputTokens !== settings.grading.maxOutputTokens ||
				requestTimeoutMinutes !== settings.grading.requestTimeoutMinutes ||
				rProviderId !== settings.report.providerId ||
				rModel !== settings.report.model)
	);
	const savedDiagnostics = $derived<DiagnosticsSettings>({
		...DEFAULT_DIAGNOSTICS,
		...settings?.diagnostics
	});
	const diagnosticsDirty = $derived(
		!!settings &&
			(dCapture !== savedDiagnostics.capturePayloads || dMaxMB !== savedDiagnostics.maxPayloadMB)
	);
	const assistantDirty = $derived(
		!!settings &&
			(aProviderId !== savedAssistant.providerId ||
				aModel !== savedAssistant.model ||
				aTemperature !== savedAssistant.temperature ||
				aPresetId !== savedAssistant.promptPresetId ||
				aPrompt !== savedAssistant.systemPrompt)
	);
	const assistantConfigured = $derived(!!(savedAssistant.providerId && savedAssistant.model));

	const hasExposed = $derived(providers.some((p) => p.exposedModels.length > 0));
	const setupStep = $derived(
		providers.length === 0
			? 0
			: !hasExposed
				? 1
				: judges.length === 0
					? 2
					: !assistantConfigured
						? 3
						: 4
	);
	const setupSteps = [
		{
			id: 'provider',
			label: 'Connect a provider',
			description: 'Anthropic, OpenAI, Gemini, local'
		},
		{ id: 'models', label: 'Choose models', description: 'Expose the models judges may use' },
		{ id: 'judges', label: 'Create judges', description: 'One or more models that grade' },
		{
			id: 'assistant',
			label: 'Choose the assistant model',
			description: 'Powers the refinement chat'
		}
	];

	const providerById = $derived(new Map(providers.map((p) => [p.id, p])));

	// ---------- providers ----------

	function upsertProvider(p: PublicProviderConfig) {
		const i = providers.findIndex((x) => x.id === p.id);
		providers = i === -1 ? [...providers, p] : providers.map((x) => (x.id === p.id ? p : x));
	}

	function openNewProvider() {
		editingProvider = undefined;
		providerDialogOpen = true;
	}
	function openEditProvider(p: PublicProviderConfig) {
		editingProvider = p;
		providerDialogOpen = true;
	}
	function openPicker(p: PublicProviderConfig) {
		pickerProvider = p;
		pickerOpen = true;
	}

	function onProviderSaved(p: PublicProviderConfig, created: boolean) {
		upsertProvider(p);
		if (created) openPicker(p);
		// Labels are denormalized onto judges.
		else if (judges.some((j) => j.providerId === p.id)) void reloadLists();
	}

	async function connect(p: PublicProviderConfig) {
		connecting = { ...connecting, [p.id]: true };
		try {
			const r = await api.connectProvider(p.id);
			if (r.provider) upsertProvider(r.provider);
			if (r.ok)
				toasts.success(
					`${p.label}: ${r.provider?.availableModels.length ?? 0} models · ${r.latencyMs} ms`
				);
			else toasts.danger(`${p.label}: ${r.error ?? 'connection failed'}`);
		} catch (e) {
			toasts.danger(errorMessage(e));
		} finally {
			connecting = { ...connecting, [p.id]: false };
		}
	}

	/** Inline rename: optimistic, rolled back with a toast on failure. */
	async function renameProvider(p: PublicProviderConfig, label: string) {
		const before = p.label;
		providers = providers.map((x) => (x.id === p.id ? { ...x, label } : x));
		try {
			upsertProvider(await api.updateProvider(p.id, { label }));
			// Labels are denormalized onto judges (providerLabel).
			if (judges.some((j) => j.providerId === p.id)) void reloadLists();
			return true;
		} catch (e) {
			providers = providers.map((x) => (x.id === p.id ? { ...x, label: before } : x));
			toasts.danger(`Could not rename provider: ${errorMessage(e)}`);
			return false;
		}
	}

	async function removeProvider(p: PublicProviderConfig) {
		const ok = await dialogs.confirm(
			`Delete the provider “${p.label}”? Its stored key and model choices are removed.`,
			{ title: 'Delete provider', intent: 'danger', okLabel: 'Delete' }
		);
		if (!ok) return;
		try {
			await api.deleteProvider(p.id);
			providers = providers.filter((x) => x.id !== p.id);
		} catch (e) {
			await dialogs.alert(errorMessage(e), { title: 'Cannot delete provider' });
		}
	}

	// ---------- judges ----------

	function openNewJudge() {
		editingJudge = undefined;
		judgeDialogOpen = true;
	}
	function openEditJudge(j: PublicJudgeConfig) {
		editingJudge = j;
		judgeDialogOpen = true;
	}

	function onJudgeSaved(j: PublicJudgeConfig) {
		const i = judges.findIndex((x) => x.id === j.id);
		judges = i === -1 ? [...judges, j] : judges.map((x) => (x.id === j.id ? j : x));
		// Judge counts on providers changed.
		void api
			.listProviders()
			.then((p) => (providers = p))
			.catch(() => {});
	}

	async function toggle(j: PublicJudgeConfig, enabled: boolean) {
		try {
			const { judge: saved } = await api.updateJudge(j.id, { enabled });
			judges = judges.map((x) => (x.id === j.id ? saved : x));
		} catch (e) {
			toasts.danger(errorMessage(e));
		}
	}

	async function renameJudge(j: PublicJudgeConfig, label: string) {
		const before = j.label;
		judges = judges.map((x) => (x.id === j.id ? { ...x, label } : x));
		try {
			const { judge: saved, staleCells } = await api.updateJudge(j.id, { label });
			judges = judges.map((x) => (x.id === j.id ? saved : x));
			if (staleCells > 0)
				toasts.warning(
					`${staleCells} graded cell${staleCells === 1 ? ' is' : 's are'} now outdated for ${saved.label}. Use Regrade stale on each rubric's Submissions tab.`,
					10000
				);
			return true;
		} catch (e) {
			judges = judges.map((x) => (x.id === j.id ? { ...x, label: before } : x));
			toasts.danger(`Could not rename judge: ${errorMessage(e)}`);
			return false;
		}
	}

	let duplicating = $state<Record<string, boolean>>({});

	async function duplicate(j: PublicJudgeConfig) {
		duplicating = { ...duplicating, [j.id]: true };
		try {
			const copy = await api.duplicateJudge(j.id);
			onJudgeSaved(copy);
			toasts.success(`Created ${copy.label}`);
			openEditJudge(copy);
		} catch (e) {
			toasts.danger(errorMessage(e));
		} finally {
			duplicating = { ...duplicating, [j.id]: false };
		}
	}

	async function removeJudge(j: PublicJudgeConfig) {
		const ok = await dialogs.confirm(
			`Delete the judge “${j.label}”? Its existing grades stay but it will no longer grade.`,
			{ title: 'Delete judge', intent: 'danger', okLabel: 'Delete' }
		);
		if (!ok) return;
		try {
			await api.deleteJudge(j.id);
			judges = judges.filter((x) => x.id !== j.id);
			await reloadLists();
		} catch (e) {
			toasts.danger(errorMessage(e));
		}
	}

	// ---------- assistant ----------

	/** Providers that expose a model (plus `current`, so a saved choice stays visible). */
	function providerOptionsWith(current: string | null) {
		return providers
			.filter((p) => p.exposedModels.length > 0 || p.id === current)
			.map((p) => ({
				value: p.id,
				label: p.label,
				description: `${kindLabel[p.kind]} · ${p.exposedModels.length} model${p.exposedModels.length === 1 ? '' : 's'}`
			}));
	}
	/** A provider's exposed models (plus `current`), with display name and context size. */
	function modelOptionsOf(p: PublicProviderConfig | undefined, current: string | null) {
		if (!p) return [];
		const ids = [...p.exposedModels];
		if (current && !ids.includes(current)) ids.unshift(current);
		return ids.map((id) => {
			const info = p.availableModels.find((m) => m.id === id);
			const name = info?.displayName && info.displayName !== id ? info.displayName : null;
			const ctx = info?.contextWindow ? `${formatContext(info.contextWindow)} context` : null;
			return {
				value: id,
				label: name ?? id,
				description: [name ? id : null, ctx].filter(Boolean).join(' · ') || undefined
			};
		});
	}
	/** After choosing provider `id`: keep `model` only if it is exposed there; pre-pick a sole model. */
	function modelAfterProvider(id: string | null, model: string | null): string | null {
		const p = id ? providerById.get(id) : undefined;
		if (p && model && p.exposedModels.includes(model)) return model;
		return p?.exposedModels.length === 1 ? p.exposedModels[0] : null;
	}

	const aProvider = $derived(aProviderId ? providerById.get(aProviderId) : undefined);
	const assistantProviderOptions = $derived(providerOptionsWith(aProviderId));
	const assistantModelOptions = $derived(modelOptionsOf(aProvider, aModel));

	const rProvider = $derived(rProviderId ? providerById.get(rProviderId) : undefined);
	const reportProviderOptions = $derived(providerOptionsWith(rProviderId));
	const reportModelOptions = $derived(modelOptionsOf(rProvider, rModel));
	const presetOptions = ASSISTANT_PROMPT_PRESETS.map((p) => ({
		value: p.id,
		label: p.name,
		description: p.summary
	}));
	const basePreset = $derived(aPresetId ? assistantPreset(aPresetId) : undefined);
	const promptCustomized = $derived(!basePreset || aPrompt !== basePreset.prompt);

	function onAssistantProvider(id: string | null) {
		aModel = modelAfterProvider(id, aModel);
	}

	function onReportProvider(id: string | null) {
		rModel = modelAfterProvider(id, rModel);
	}

	/** The preset Select's value; choosing one replaces the prompt (after confirming lost edits). */
	let presetChoice = $derived<string | null>(aPresetId);

	async function choosePreset(id: string | null) {
		if (!id) return;
		const next = assistantPreset(id);
		if (promptCustomized && aPrompt.trim() && aPrompt !== next.prompt) {
			const ok = await dialogs.confirm(
				`Replace your edited prompt with the “${next.name}” preset? Your edits are lost.`,
				{ title: 'Replace prompt', okLabel: 'Replace' }
			);
			if (!ok) {
				presetChoice = aPresetId;
				return;
			}
		}
		aPresetId = next.id;
		aPrompt = next.prompt;
	}

	function resetPrompt() {
		const p = basePreset ?? assistantPreset(DEFAULT_ASSISTANT.promptPresetId ?? '');
		aPresetId = p.id;
		aPrompt = p.prompt;
	}

	async function saveAssistant() {
		savingAssistant = true;
		try {
			setSettings(
				await api.updateSettings({
					assistant: {
						providerId: aProviderId,
						model: aProviderId ? aModel : null,
						temperature: Math.min(1, Math.max(0, aTemperature ?? DEFAULT_ASSISTANT.temperature)),
						promptPresetId: aPresetId,
						systemPrompt: aPrompt
					}
				}),
				'assistant'
			);
			toasts.success('Assistant saved');
		} catch (e) {
			toasts.danger(errorMessage(e));
		} finally {
			savingAssistant = false;
		}
	}

	// ---------- grading ----------

	async function saveSettings() {
		savingSettings = true;
		try {
			setSettings(
				await api.updateSettings({
					globalConcurrency: Math.max(1, Math.round(globalConcurrency ?? 1)),
					disagreementThreshold: disagreementThreshold ?? 0.15,
					grading: {
						maxOutputTokens: Math.round(maxOutputTokens ?? 16000),
						requestTimeoutMinutes: Math.round(requestTimeoutMinutes ?? 15)
					},
					report: rProviderId
						? { providerId: rProviderId, model: rModel }
						: { providerId: null, model: null }
				}),
				'grading'
			);
			toasts.success('Grading settings saved');
		} catch (e) {
			toasts.danger(errorMessage(e));
		} finally {
			savingSettings = false;
		}
	}

	// ---------- diagnostics ----------

	const CAPTURE_HINT: Record<string, string> = {
		off: 'No raw requests or responses are stored. Token counts and errors are still logged.',
		failures:
			'Failures only keeps requests that errored, retried or needed a repair attempt — enough to debug structured-output parsing errors.',
		all: 'Every LLM request and response is stored (grading, compile, chat, provider tests). Uses the most space.'
	};

	async function saveDiagnostics() {
		savingDiagnostics = true;
		try {
			setSettings(
				await api.updateSettings({
					diagnostics: {
						capturePayloads: dCapture as DiagnosticsSettings['capturePayloads'],
						maxPayloadMB: Math.min(10000, Math.max(10, Math.round(dMaxMB ?? 500)))
					}
				}),
				'diagnostics'
			);
			toasts.success('Diagnostics settings saved');
			void loadStats();
		} catch (e) {
			toasts.danger(errorMessage(e));
		} finally {
			savingDiagnostics = false;
		}
	}

	async function purgePayloads() {
		const ok = await dialogs.confirm(
			'Delete every captured raw request and response? The activity log (timing, tokens, errors) stays. This cannot be undone.',
			{ title: 'Purge captured payloads', intent: 'danger', okLabel: 'Purge' }
		);
		if (!ok) return;
		purging = true;
		try {
			await api.purgePayloads();
			toasts.success('Captured payloads purged');
			await loadStats();
		} catch (e) {
			toasts.danger(errorMessage(e));
		} finally {
			purging = false;
		}
	}

	const selfTestProviderOptions = $derived(
		providers.map((p) => ({
			value: p.id,
			label: p.label,
			description: p.exposedModels.length
				? `${kindLabel[p.kind]} · tests ${p.exposedModels[0]}`
				: `${kindLabel[p.kind]} · no exposed models: tests the model listing`
		}))
	);

	$effect(() => {
		if (!stProviderId && providers.length) stProviderId = providers[0].id;
	});

	const usagePercent = $derived(
		payloadStats && savedDiagnostics.maxPayloadMB > 0
			? (payloadStats.compressedBytes / (savedDiagnostics.maxPayloadMB * 1024 * 1024)) * 100
			: 0
	);

	// ---------- folds (remembered per block) ----------

	// Diagnostics is rarely needed: folded by default, its status shown in the header.
	const diagnosticsFold = new Fold('diagnostics');
	const decisionsFold = new Fold('captureDecisions');
	// Links to Settings → Diagnostics (from the Activity request dialog) should land on it open.
	$effect(() => {
		if (location.hash === '#diagnostics') diagnosticsFold.open = true;
	});

	const CAPTURE_LABEL: Record<DiagnosticsSettings['capturePayloads'], string> = {
		off: 'Capture off',
		failures: 'Capturing failures',
		all: 'Capturing all'
	};

	/** The latest self-test: this page's run, else the newest forced capture since the server started. */
	const selfTest = $derived.by((): { ok: boolean } | null => {
		if (stReport) return { ok: stReport.ok };
		const d = decisions.find((x) => x.forced);
		return d ? { ok: d.decision === 'stored' } : null;
	});
</script>

<Page
	title="Settings"
	subtitle="LLM providers, judges, the refinement assistant, grading, document integrity and diagnostics"
>
	{#if loading}
		<div class="center"><Spinner label="Loading settings" /></div>
	{:else if loadError}
		<EmptyState
			intent="danger"
			icon="error"
			title="Could not load settings"
			description={loadError}
		>
			{#snippet actions()}<Button icon="refresh" onclick={load}>Retry</Button>{/snippet}
		</EmptyState>
	{:else}
		<!-- One column; two once the content is wide (min column width 860px: a 1800px viewport
		     less the page padding and a scrollbar). The panels are packed masonry-style, each into
		     the currently shortest column, so the columns stay about equally tall whatever the
		     number of providers/judges or which blocks are folded. The DOM (tab, single-column)
		     order is the list order below. -->
		<div class="settings-page">
			{#if setupStep < setupSteps.length}
				<Panel title="Get started">
					<Stepper steps={setupSteps} current={setupStep} />
				</Panel>
			{/if}
			<Masonry
				items={[
					providersPanel,
					judgesPanel,
					assistantPanel,
					gradingPanel,
					integrityPanel,
					diagnosticsPanel
				]}
				item={panelItem}
				minColumnWidth={860}
				gap={4}
				aria-label="Settings"
			/>
		</div>
	{/if}
</Page>

{#snippet panelItem(panel: Snippet)}
	{@render panel()}
{/snippet}

{#snippet providersPanel()}
	<Panel
		title="Providers"
		subtitle="Connect an LLM service, then choose which of its models judges and the assistant may use"
	>
		{#snippet actions()}
			<Button size="sm" variant="filled" intent="primary" icon="plus" onclick={openNewProvider}>
				Add provider
			</Button>
		{/snippet}
		{#if providers.length === 0}
			<EmptyState
				icon="database"
				title="No providers yet"
				description="1. Connect a provider → 2. Choose models → 3. Create judges. Start with Anthropic, OpenAI, Gemini or a local OpenAI-compatible server (Ollama, vLLM, LM Studio)."
			>
				{#snippet actions()}
					<Button variant="filled" intent="primary" icon="plus" onclick={openNewProvider}>
						Add provider
					</Button>
				{/snippet}
			</EmptyState>
		{:else}
			<Table
				dense
				hover
				columns={[
					'Provider',
					'Connection',
					'Models',
					{ header: 'Parallel', align: 'end', width: '4.5rem' },
					{ header: 'Judges', align: 'end', width: '4.5rem' },
					{ header: '', width: '3.5rem' }
				]}
			>
				{#each providers as p (p.id)}
					<tr>
						<td class="provider">
							<InlineName
								value={p.label}
								label="Provider label"
								save={(v: string) => renameProvider(p, v)}
							/>
							<Text as="div" size="xs" tone="muted">{kindLabel[p.kind]}</Text>
							{#if p.kind === 'openai-compatible' && p.structuredOutput && structuredOutputTag[p.structuredOutput]}
								<Tooltip
									text={`Structured output: ${structuredOutputOptions.find((o) => o.value === p.structuredOutput)?.label ?? p.structuredOutput}`}
								>
									<Tag size="sm" variant="outlined" intent="accent">
										{structuredOutputTag[p.structuredOutput]}
									</Tag>
								</Tooltip>
							{/if}
							{#if p.baseUrl}
								<Text as="div" size="xs" mono tone="muted" wrap="anywhere">
									{p.baseUrl}
								</Text>
							{/if}
						</td>
						<td class="connection">
							<Cluster gap={1} align="center">
								{#if p.status === 'connected'}
									<Tag size="sm" intent="success" icon="success">Connected</Tag>
								{:else if p.status === 'error'}
									<Tag size="sm" intent="danger" icon="error">Error</Tag>
								{:else}
									<Tag size="sm" variant="outlined">Not connected</Tag>
								{/if}
								{#if p.hasApiKey}
									<Tooltip text="API key stored">
										<Tag size="sm" variant="outlined" icon="key">Key</Tag>
									</Tooltip>
								{:else if p.usesEnvKey}
									<Tooltip text="API key from an environment variable">
										<Tag size="sm" variant="outlined" intent="primary" icon="key">Env</Tag>
									</Tooltip>
								{:else if p.kind !== 'openai-compatible'}
									<Tag size="sm" intent="warning" icon="warning">No key</Tag>
								{/if}
							</Cluster>
							{#if p.status === 'error'}
								<Text
									as="div"
									size="xs"
									tone="danger"
									wrap="anywhere"
									class="last-error"
									title={p.lastError ?? 'Connection failed'}
								>
									{p.lastError ?? 'Connection failed'}
								</Text>
							{/if}
						</td>
						<td>
							{#if p.exposedModels.length === 0}
								<Tag size="sm" intent={p.availableModels.length ? 'warning' : 'neutral'}>
									0 of {p.availableModels.length} exposed
								</Tag>
							{:else}
								<Text size="sm">
									{p.exposedModels.length} of {p.availableModels.length} exposed
								</Text>
							{/if}
						</td>
						<td class="num">
							<Tooltip text="Max parallel calls, shared by this provider's judges">
								<span>{p.maxConcurrency}</span>
							</Tooltip>
						</td>
						<td class="num">{p.judgeCount}</td>
						<td>
							<div class="row-menu">
								{#if connecting[p.id]}<Spinner size={14} label="Connecting" />{/if}
								<MenuButton
									label={`Actions for ${p.label}`}
									icon="more"
									iconOnly
									tooltip="Actions"
									size="sm"
									variant="minimal"
									align="end"
									items={[
										{
											label: p.status === 'connected' ? 'Refresh models' : 'Connect',
											icon: p.status === 'connected' ? 'refresh' : 'zap',
											disabled: !!connecting[p.id],
											tooltip: connecting[p.id] ? 'Connecting…' : undefined,
											onselect: () => void connect(p)
										},
										{ label: 'Models', icon: 'layers', onselect: () => openPicker(p) },
										{ label: 'Edit', icon: 'edit', onselect: () => openEditProvider(p) },
										{ divider: true },
										{
											label: 'Delete',
											icon: 'trash',
											danger: true,
											onselect: () => void removeProvider(p)
										}
									]}
								/>
							</div>
						</td>
					</tr>
				{/each}
			</Table>
		{/if}
	</Panel>
{/snippet}

{#snippet judgesPanel()}
	<Panel title="Judges" subtitle="Each enabled judge grades every submission × criterion cell">
		{#snippet actions()}
			<Button
				size="sm"
				variant="filled"
				intent="primary"
				icon="plus"
				disabled={!hasExposed}
				disabledReason="Connect a provider and expose at least one model first"
				onclick={openNewJudge}
			>
				Add judge
			</Button>
		{/snippet}
		{#if judges.length === 0}
			<EmptyState
				icon="users"
				title="No judges yet"
				description={hasExposed
					? 'Create a judge from one of your exposed models. Using several judges surfaces disagreement on ambiguous criteria.'
					: 'Judges are built from exposed provider models. Connect a provider and choose its models first.'}
			>
				{#snippet actions()}
					<Button
						variant="filled"
						intent="primary"
						icon="plus"
						disabled={!hasExposed}
						disabledReason="Connect a provider and expose at least one model first"
						onclick={openNewJudge}
					>
						Add judge
					</Button>
				{/snippet}
			</EmptyState>
		{:else}
			<Table
				dense
				hover
				columns={[
					{ header: 'Enabled', width: '4.5rem' },
					'Label',
					'Provider / model',
					'Persona',
					{ header: 'Temp', align: 'end', width: '3.5rem' },
					{ header: '', width: '3.5rem' }
				]}
			>
				{#each judges as j (j.id)}
					{@const p = providerById.get(j.providerId)}
					{@const mname = modelName(p, j.model)}
					<tr>
						<td>
							<Switch
								checked={j.enabled}
								aria-label={`Enable ${j.label}`}
								onchange={(v) => toggle(j, v)}
							/>
						</td>
						<td>
							<InlineName
								value={j.label}
								label="Judge label"
								save={(v: string) => renameJudge(j, v)}
							/>
						</td>
						<td class="model">
							<Text as="div" size="sm">{j.providerLabel}</Text>
							{#if mname === j.model}
								<Text as="div" size="xs" mono tone="muted" wrap="anywhere">{j.model}</Text>
							{:else}
								<!-- The display name usually embeds the id; the exact id is in the tip. -->
								<Tooltip text={`Model id: ${j.model}`}>
									<Text as="div" size="xs" mono tone="muted" wrap="anywhere">{mname}</Text>
								</Tooltip>
							{/if}
						</td>
						<td>
							<Cluster gap={1} align="center">
								{#if j.persona?.role}
									<Tooltip text={j.persona.role}>
										<Text size="sm">{personaName(j.persona)}</Text>
									</Tooltip>
								{:else}
									<Text size="sm">{personaName(j.persona)}</Text>
								{/if}
								{#if j.persona}
									<Tag size="sm" variant="outlined" intent={stanceIntent[j.persona.stance]}>
										{stanceLabel(j.persona.stance)}
									</Tag>
								{/if}
							</Cluster>
						</td>
						<td class="num">{j.temperature}</td>
						<td>
							<div class="row-menu">
								{#if duplicating[j.id]}<Spinner size={14} label="Duplicating" />{/if}
								<MenuButton
									label={`Actions for ${j.label}`}
									icon="more"
									iconOnly
									tooltip="Actions"
									size="sm"
									variant="minimal"
									align="end"
									items={[
										{ label: 'Edit', icon: 'edit', onselect: () => openEditJudge(j) },
										{
											label: 'Duplicate',
											icon: 'copy',
											description: 'e.g. to add another persona on the same model',
											disabled: !!duplicating[j.id],
											onselect: () => void duplicate(j)
										},
										{ divider: true },
										{
											label: 'Delete',
											icon: 'trash',
											danger: true,
											onselect: () => void removeJudge(j)
										}
									]}
								/>
							</div>
						</td>
					</tr>
				{/each}
			</Table>
		{/if}
	</Panel>
{/snippet}

{#snippet assistantPanel()}
	<div id="assistant">
		<Panel title="Assistant" subtitle="The model behind the rubric refinement chat">
			{#snippet actions()}
				{#if assistantConfigured}
					<Tag size="sm" intent="success" icon="success">Configured</Tag>
				{:else}
					<Tag size="sm" intent="warning" icon="warning">Not configured</Tag>
				{/if}
			{/snippet}
			<div class="form">
				{#if !hasExposed}
					<Callout intent="neutral">
						Connect a provider and expose at least one model to choose the assistant.
					</Callout>
				{/if}
				<div class="row model-row">
					<Select
						label="Provider"
						placeholder="Choose a provider"
						options={assistantProviderOptions}
						bind:value={aProviderId}
						onchange={onAssistantProvider}
						disabled={assistantProviderOptions.length === 0}
					/>
					<Select
						label="Model"
						placeholder={aProvider ? 'Choose a model' : 'Choose a provider first'}
						options={assistantModelOptions}
						bind:value={aModel}
						disabled={!aProvider}
						searchable={assistantModelOptions.length > 8}
					/>
					<NumberInput label="Temperature" bind:value={aTemperature} min={0} max={1} step={0.1} />
				</div>

				<div class="prompt-head">
					<Select
						label="Prompt preset"
						options={presetOptions}
						bind:value={presetChoice}
						onchange={choosePreset}
						fieldClass="preset"
					/>
					<Cluster gap={2} align="center">
						{#if promptCustomized}
							<Tag size="sm" variant="outlined" intent="primary" icon="edit">
								{basePreset ? `Custom (based on ${basePreset.name})` : 'Custom'}
							</Tag>
							<Button size="sm" variant="minimal" icon="refresh" onclick={resetPrompt}>
								Reset to preset
							</Button>
						{/if}
					</Cluster>
				</div>
				<Textarea
					label="System prompt"
					bind:value={aPrompt}
					mono
					autosize
					minRows={10}
					maxRows={22}
				/>
				<Text size="xs" tone="muted">
					EvalBot always adds fixed safety rules first (edits are only proposed, never auto-applied;
					document text is treated as untrusted). Used for the refinement chat; compiling measures
					uses a fixed prompt.
				</Text>
				<Cluster gap={3} align="center">
					<Button
						variant="filled"
						intent="primary"
						icon="save"
						disabled={!assistantDirty}
						loading={savingAssistant}
						onclick={saveAssistant}
					>
						Save assistant
					</Button>
					{#if assistantDirty}
						<Text size="sm" tone="muted">Unsaved changes</Text>
					{/if}
				</Cluster>
			</div>
		</Panel>
	</div>
{/snippet}

{#snippet gradingPanel()}
	<Panel title="Grading" subtitle="Applies to every rubric">
		<div class="form">
			<div class="row">
				<NumberInput
					label="Global concurrency"
					bind:value={globalConcurrency}
					min={1}
					max={64}
					step={1}
					hint="Max grading requests in flight across all judges and providers. It caps every provider's own limit: raise both to run more at once."
				/>
				<NumberInput
					label="Disagreement threshold"
					bind:value={disagreementThreshold}
					min={0}
					max={1}
					step={0.05}
					hint="Std-dev of normalized (0–1) scores above which judges are flagged"
				/>
			</div>
			<div class="row">
				<NumberInput
					label="Max output tokens"
					bind:value={maxOutputTokens}
					min={256}
					max={1000000}
					step={1000}
					hint="Per grading request. Raise it when judges grade many criteria in one request; the document plus this cap must fit the model's context window."
				/>
				<NumberInput
					label="Request timeout (minutes)"
					bind:value={requestTimeoutMinutes}
					min={1}
					max={1440}
					step={1}
					hint="Longest a grading request may take, retries included, before it fails."
				/>
			</div>
			<div class="row model-row">
				<Select
					label="Report model: provider"
					placeholder="Choose a provider"
					options={reportProviderOptions}
					bind:value={rProviderId}
					onchange={onReportProvider}
					disabled={reportProviderOptions.length === 0}
				/>
				<Select
					label="Report model"
					placeholder={rProvider ? 'Choose a model' : 'Choose a provider first'}
					options={reportModelOptions}
					bind:value={rModel}
					disabled={!rProvider}
					searchable={reportModelOptions.length > 8}
				/>
			</div>
			<Text size="sm" tone="muted">
				The report model writes the summary report's one-page synthesis of the judges' views for
				each submission and criterion. It reads the judges' grades, not the documents.
			</Text>
			<div>
				<Button
					variant="filled"
					intent="primary"
					icon="save"
					disabled={!settingsDirty}
					loading={savingSettings}
					onclick={saveSettings}
				>
					Save grading settings
				</Button>
			</div>
		</div>
	</Panel>
{/snippet}

{#snippet integrityPanel()}
	<div id="integrity">
		<IntegrityPanel {providers} {settings} onsaved={(s: AppSettings) => (settings = s)} />
	</div>
{/snippet}

{#snippet diagnosticsPanel()}
	<div id="diagnostics">
		<Panel
			title="Diagnostics"
			subtitle="Capture raw HTTP requests and responses of LLM calls for debugging (Activity tab)"
			collapsible
			bind:open={diagnosticsFold.open}
		>
			{#snippet actions()}
				<Cluster gap={1} align="center">
					<Tag
						size="sm"
						variant="outlined"
						intent={savedDiagnostics.capturePayloads === 'off' ? 'neutral' : 'primary'}
					>
						{CAPTURE_LABEL[savedDiagnostics.capturePayloads]}
					</Tag>
					{#if selfTest}
						<Tag
							size="sm"
							intent={selfTest.ok ? 'success' : 'warning'}
							icon={selfTest.ok ? 'success' : 'warning'}
						>
							{selfTest.ok ? 'Self-test passed' : 'Self-test failed'}
						</Tag>
					{:else}
						<Tag size="sm" variant="outlined">Self-test not run</Tag>
					{/if}
				</Cluster>
			{/snippet}
			<div class="form">
				<SegmentedControl
					label="Capture raw exchanges"
					options={[
						{ value: 'off', label: 'Off' },
						{ value: 'failures', label: 'Failures only' },
						{ value: 'all', label: 'All requests' }
					]}
					bind:value={dCapture}
				/>
				<Text size="sm" tone="muted">{CAPTURE_HINT[dCapture]}</Text>
				<div class="cap">
					<NumberInput
						label="Storage cap (MB)"
						bind:value={dMaxMB}
						min={10}
						max={10000}
						step={10}
						hint="Compressed size; the oldest captures are pruned first"
					/>
				</div>
				<div class="usage">
					{#if payloadStats}
						<Text size="sm">
							{bytes(payloadStats.compressedBytes)} in {payloadStats.requests}
							request{payloadStats.requests === 1 ? '' : 's'}
							<Text as="span" size="sm" tone="muted">
								({payloadStats.count} exchange{payloadStats.count === 1 ? '' : 's'}, cap
								{savedDiagnostics.maxPayloadMB} MB)
							</Text>
						</Text>
						<ProgressBar
							role="meter"
							size="sm"
							value={Math.min(100, usagePercent)}
							intent={usagePercent > 90 ? 'warning' : 'primary'}
							label="Captured payload storage"
							valueText={`${bytes(payloadStats.compressedBytes)} of ${savedDiagnostics.maxPayloadMB} MB`}
						/>
					{:else if statsError}
						<Text size="sm" tone="danger">Could not read storage usage: {statsError}</Text>
					{:else}
						<Spinner size={16} label="Loading storage usage" />
					{/if}
				</div>
				<Text size="xs" tone="muted">
					Captured bodies include the submission text sent to the model. They stay in EvalBot's
					local database and are never sent anywhere; credential headers (API keys, authorization)
					are never stored.
				</Text>
				<Cluster gap={3} align="center">
					<Button
						variant="filled"
						intent="primary"
						icon="save"
						disabled={!diagnosticsDirty}
						loading={savingDiagnostics}
						onclick={saveDiagnostics}
					>
						Save diagnostics
					</Button>
					<Button
						variant="outlined"
						intent="danger"
						icon="trash"
						loading={purging}
						disabled={!payloadStats?.count}
						disabledReason="Nothing captured"
						onclick={purgePayloads}
					>
						Purge captured payloads
					</Button>
					{#if diagnosticsDirty}
						<Text size="sm" tone="muted">Unsaved changes</Text>
					{/if}
				</Cluster>

				<div class="selftest">
					<Text><strong>Capture self-test</strong></Text>
					<Text size="sm" tone="muted">
						Sends one tiny request to the provider (its first exposed model) through the same path
						as grading, with capture forced on for that request only, and reports what the capture
						layer saw. The saved mode is not changed.
					</Text>
					<div class="selftest-row">
						<Select
							label="Provider"
							placeholder={providers.length ? 'Choose a provider' : 'No providers yet'}
							options={selfTestProviderOptions}
							bind:value={stProviderId}
							disabled={providers.length === 0}
						/>
						<Button
							variant="outlined"
							intent="primary"
							icon="play"
							loading={stRunning}
							disabled={!stProviderId}
							disabledReason="Choose a provider"
							onclick={runSelfTest}
						>
							Run self-test
						</Button>
					</div>
					{#if stReport}
						<Callout
							intent={stReport.ok ? 'success' : 'warning'}
							title={stReport.ok
								? 'Capture works: payloads were stored'
								: 'Capture did not store payloads'}
						>
							<ol class="steps">
								{#each stReport.steps as st, i (i)}
									<li class:bad={!st.ok}>
										<span class="mark" aria-label={st.ok ? 'passed' : 'failed'}>
											{st.ok ? '✓' : '✗'}
										</span>
										<span><strong>{st.name}</strong> — {st.detail}</span>
									</li>
								{/each}
							</ol>
							{#if stReport.requestId}
								<!-- eslint-disable svelte/no-navigation-without-resolve -- resolved path + query -->
								<a
									href={`${resolve('/activity')}?request=${encodeURIComponent(stReport.requestId)}`}
								>
									Open the request in Activity
								</a>
								<!-- eslint-enable svelte/no-navigation-without-resolve -->
							{/if}
						</Callout>
					{/if}
				</div>

				<FoldSection fold={decisionsFold} divided>
					{#snippet summary()}
						<Text><strong>Recent capture decisions</strong></Text>
						{#if decisionsError}
							<Tag size="sm" intent="danger">Could not load</Tag>
						{:else if decisions.length === 0}
							<Text size="sm" tone="muted">none yet</Text>
						{:else}
							{@const latest = DECISION_TAG[decisions[0].decision]}
							<Text size="sm" tone="muted">
								{decisions.length} shown · latest {timeOf(decisions[0].at)}
							</Text>
							<Tag size="sm" intent={latest.intent}>{latest.label}</Tag>
						{/if}
					{/snippet}
					<Cluster gap={2} align="center">
						<Text size="sm" tone="muted">
							Why each recent request's payloads were or were not stored (kept in memory, last 200;
							cleared on restart).
						</Text>
						<Button variant="minimal" size="sm" icon="refresh" onclick={loadDecisions}>
							Refresh
						</Button>
					</Cluster>
					{#if decisionsError}
						<Text size="sm" tone="danger">{decisionsError}</Text>
					{:else if decisions.length === 0}
						<Text size="sm" tone="muted">No LLM requests since the server started.</Text>
					{:else}
						<Table
							dense
							columns={[
								'Time',
								'Purpose',
								'Provider · model',
								'Mode',
								{ header: 'Exch.', align: 'end', width: '3.5rem' },
								'Decision',
								'Reason',
								{ header: '', width: '4rem' }
							]}
						>
							{#each decisions as d (d.requestId)}
								{@const tag = DECISION_TAG[d.decision]}
								<tr>
									<td class="nowrap">{timeOf(d.at)}</td>
									<td class="nowrap">{purposeLabel(d.purpose)}</td>
									<td>{d.providerLabel}{d.model ? ` · ${d.model}` : ''}</td>
									<td class="nowrap">
										{d.forced
											? 'forced'
											: d.modeAtStart === d.modeAtFinish
												? d.modeAtStart
												: `${d.modeAtStart} → ${d.modeAtFinish}`}
									</td>
									<td class="num">{d.exchangesObserved}</td>
									<td><Tag size="sm" intent={tag.intent}>{tag.label}</Tag></td>
									<td class="reason">
										<Tooltip text={d.reason}>
											<span class="truncate">{d.reason}</span>
										</Tooltip>
									</td>
									<td>
										<!-- eslint-disable svelte/no-navigation-without-resolve -- resolved path + query -->
										<a href={`${resolve('/activity')}?request=${encodeURIComponent(d.requestId)}`}>
											Open
										</a>
										<!-- eslint-enable svelte/no-navigation-without-resolve -->
									</td>
								</tr>
							{/each}
						</Table>
					{/if}
				</FoldSection>
			</div>
		</Panel>
	</div>
{/snippet}

<ProviderDialog
	bind:open={providerDialogOpen}
	provider={editingProvider}
	onsaved={onProviderSaved}
/>
<ModelPicker bind:open={pickerOpen} provider={pickerProvider} {judges} onsaved={upsertProvider} />
<JudgeDialog bind:open={judgeDialogOpen} judge={editingJudge} {providers} onsaved={onJudgeSaved} />

<style>
	/* Capped so rows stay readable on very wide screens (left-aligned under the page title); at most
	   two masonry columns fit in it. */
	.settings-page {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-4);
		max-width: 2400px;
	}
	.center {
		display: flex;
		justify-content: center;
		padding: var(--tr-space-8);
	}
	.form {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
		max-width: 56rem;
	}
	.row {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
		gap: var(--tr-space-3);
	}
	/* Provider and model share the row; temperature only needs a narrow field. Wraps on phones. */
	.model-row {
		display: flex;
		flex-wrap: wrap;
	}
	.model-row > :global(*) {
		flex: 1 1 12rem;
		min-width: 0;
	}
	.model-row > :global(:nth-child(2)) {
		flex: 1.4 1 14rem;
	}
	.model-row > :global(:last-child) {
		flex: 0 1 9rem;
	}
	/* Keep the editable labels and model ids readable when the tables share the row. */
	.provider {
		min-width: 15rem;
	}
	.model {
		min-width: 13rem;
	}
	.prompt-head {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: var(--tr-space-3);
	}
	.prompt-head :global(.preset) {
		flex: 1 1 16rem;
		max-width: 26rem;
	}
	.connection :global(.last-error) {
		display: -webkit-box;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		overflow: hidden;
		max-width: 18rem;
		margin-top: var(--tr-space-1);
	}
	.cap {
		max-width: 20rem;
	}
	.usage {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		max-width: 32rem;
	}
	.num {
		text-align: end;
		font-variant-numeric: tabular-nums;
	}
	.row-menu {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: var(--tr-space-1);
	}
	.selftest {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		margin-top: var(--tr-space-4);
		padding-top: var(--tr-space-4);
		border-top: 1px solid var(--tr-border, rgba(127, 127, 127, 0.25));
	}
	.selftest-row {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: var(--tr-space-3);
	}
	.selftest-row > :global(:first-child) {
		flex: 1 1 16rem;
		max-width: 26rem;
	}
	.steps {
		margin: 0 0 var(--tr-space-2);
		padding: 0;
		list-style: none;
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-1);
	}
	.steps li {
		display: flex;
		gap: var(--tr-space-2);
		overflow-wrap: anywhere;
	}
	.mark {
		flex: none;
		font-weight: 700;
		color: var(--tr-success, #2e7d32);
	}
	.steps li.bad .mark {
		color: var(--tr-danger, #c62828);
	}
	.nowrap {
		white-space: nowrap;
	}
	.reason {
		max-width: 22rem;
	}
	.truncate {
		display: block;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		max-width: 22rem;
	}
</style>
