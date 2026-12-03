<script lang="ts">
	// Settings → Document integrity: what judges receive from hidden text, and LLM screening of
	// submissions for instructions aimed at AI judges. Saved explicitly, like the other panels.
	import {
		Button,
		Callout,
		Cluster,
		Panel,
		RadioGroup,
		Select,
		Slider,
		Switch,
		Tag,
		Text,
		toasts
	} from '@ruckc/truss-ui';
	import FoldSection from '#lib/components/settings/FoldSection.svelte';
	import { Fold } from '#lib/components/settings/fold.svelte';
	import { api, errorMessage } from '#lib/client/api';
	import { POLICY_OPTIONS, integrityOf } from '#lib/client/integrity';
	import { formatContext, kindLabel } from '#lib/client/providers';
	import type { AppSettings, HiddenTextPolicy, PublicProviderConfig } from '#lib/types';

	let {
		providers,
		settings,
		onsaved
	}: {
		providers: PublicProviderConfig[];
		settings: AppSettings | null;
		onsaved: (s: AppSettings) => void;
	} = $props();

	const saved = $derived(integrityOf(settings));

	// Draft (reset from the saved settings whenever they change).
	let policy = $state<string>('exclude');
	let enabled = $state(false);
	let providerId = $state<string | null>(null);
	let model = $state<string | null>(null);
	let auto = $state(false);
	let minConfidence = $state<number | null>(0.6);
	let saving = $state(false);

	// Keyed on content, so saving another panel (a new settings object) keeps unsaved edits here.
	const savedKey = $derived(JSON.stringify(saved));
	$effect(() => {
		const s = JSON.parse(savedKey) as typeof saved;
		policy = s.hiddenTextPolicy;
		enabled = s.screening.enabled;
		providerId = s.screening.providerId;
		model = s.screening.model;
		auto = s.screening.autoOnUpload;
		minConfidence = s.screening.minConfidence;
	});

	const dirty = $derived(
		policy !== saved.hiddenTextPolicy ||
			enabled !== saved.screening.enabled ||
			providerId !== saved.screening.providerId ||
			model !== saved.screening.model ||
			auto !== saved.screening.autoOnUpload ||
			(minConfidence ?? 0.6) !== saved.screening.minConfidence
	);
	const configured = $derived(
		saved.screening.enabled && !!saved.screening.providerId && !!saved.screening.model
	);

	const providerById = $derived(new Map(providers.map((p) => [p.id, p])));
	const provider = $derived(providerId ? providerById.get(providerId) : undefined);
	const providerOptions = $derived(
		providers
			.filter((p) => p.exposedModels.length > 0 || p.id === providerId)
			.map((p) => ({
				value: p.id,
				label: p.label,
				description: `${kindLabel[p.kind]} · ${p.exposedModels.length} model${p.exposedModels.length === 1 ? '' : 's'}`
			}))
	);
	const modelOptions = $derived.by(() => {
		const p = provider;
		if (!p) return [];
		const ids = [...p.exposedModels];
		if (model && !ids.includes(model)) ids.unshift(model);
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
	});

	function onProvider(id: string | null) {
		const p = id ? providerById.get(id) : undefined;
		if (!p || !model || !p.exposedModels.includes(model))
			model = p?.exposedModels.length === 1 ? p.exposedModels[0] : null;
	}

	const missingModel = $derived(enabled && (!providerId || !model));
	const pct = (n: number) => `${Math.round(n * 100)}%`;
	// The confidence threshold is rarely changed: folded by default, its value in the summary.
	const advancedFold = new Fold('integrityAdvanced');

	async function save() {
		saving = true;
		try {
			const s = await api.updateSettings({
				integrity: {
					hiddenTextPolicy: policy as HiddenTextPolicy,
					screening: {
						enabled,
						providerId,
						model: providerId ? model : null,
						autoOnUpload: auto,
						minConfidence: Math.min(0.95, Math.max(0.3, minConfidence ?? 0.6))
					}
				}
			});
			const policyChanged = s.integrity?.hiddenTextPolicy !== saved.hiddenTextPolicy;
			onsaved(s);
			toasts.success(
				policyChanged
					? 'Integrity settings saved — grades of submissions with hidden text are now outdated'
					: 'Integrity settings saved'
			);
		} catch (e) {
			toasts.danger(errorMessage(e));
		} finally {
			saving = false;
		}
	}
</script>

<Panel
	title="Document integrity"
	subtitle="Hidden text and instructions aimed at AI judges in submissions"
>
	{#snippet actions()}
		{#if configured}
			<Tag size="sm" intent="success" icon="sparkles">AI screening on</Tag>
		{:else}
			<Tag size="sm" intent="neutral" icon="shield">Scanning only</Tag>
		{/if}
	{/snippet}
	<div class="form">
		<Text size="sm" tone="muted">
			Every upload is scanned for text a person can't see (white or microscopic text, text off the
			page or under shapes, hidden Word runs, comments, metadata, invisible Unicode) and for phrases
			addressing an AI evaluator. Findings appear on the Submissions tab.
		</Text>

		<RadioGroup label="Hidden text sent to judges" options={POLICY_OPTIONS} bind:value={policy} />
		<Text size="xs" tone="muted" class="note">
			Changing this outdates grades of submissions that contain hidden text.
		</Text>

		<div class="screening">
			<Switch
				bind:checked={enabled}
				label="AI screening"
				description="A model reads each submission and flags passages that try to instruct an AI (catches paraphrased and non-English injections the scanner misses). Flagged passages are marked for judges."
			/>
			{#if enabled}
				{#if providerOptions.length === 0}
					<Callout intent="neutral">
						Connect a provider and expose at least one model to choose a screening model. A small
						local model works well.
					</Callout>
				{/if}
				<div class="model-row">
					<Select
						label="Provider"
						placeholder="Choose a provider"
						options={providerOptions}
						bind:value={providerId}
						onchange={onProvider}
						disabled={providerOptions.length === 0}
					/>
					<Select
						label="Model"
						placeholder={provider ? 'Choose a model' : 'Choose a provider first'}
						options={modelOptions}
						bind:value={model}
						disabled={!provider}
						searchable={modelOptions.length > 8}
					/>
				</div>
				<Switch
					bind:checked={auto}
					label="Screen new submissions automatically"
					description="Queues screening for every new or changed submission. Otherwise use “Screen with AI” on the Submissions tab."
				/>
				<FoldSection fold={advancedFold}>
					{#snippet summary()}
						<Text size="sm"><strong>Advanced</strong></Text>
						<Text size="sm" tone="muted">
							Minimum confidence {pct(minConfidence ?? 0.6)}
						</Text>
					{/snippet}
					<div class="conf">
						<Slider
							label="Minimum confidence"
							bind:value={minConfidence}
							min={0.3}
							max={0.95}
							step={0.05}
							format={pct}
						/>
						<Text size="xs" tone="muted">
							Passages the model flags with less confidence than this are ignored. Lower catches
							more but adds false alarms on proposals that legitimately discuss AI; higher only
							keeps clear cases. Default 60%.
						</Text>
					</div>
				</FoldSection>
			{/if}
		</div>

		<Cluster gap={3} align="center">
			<Button
				variant="filled"
				intent="primary"
				icon="save"
				disabled={!dirty || missingModel}
				disabledReason={missingModel ? 'Choose a screening provider and model' : undefined}
				loading={saving}
				onclick={save}
			>
				Save integrity settings
			</Button>
			{#if dirty}
				<Text size="sm" tone="muted">Unsaved changes</Text>
			{/if}
		</Cluster>
	</div>
</Panel>

<style>
	.form {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
		max-width: 56rem;
	}
	.form :global(.note) {
		margin-top: calc(-1 * var(--tr-space-2));
	}
	.screening {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
		padding-top: var(--tr-space-2);
		border-top: 1px solid var(--tr-outline-variant);
	}
	.model-row {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
		gap: var(--tr-space-3);
	}
	.conf {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-1);
		max-width: 32rem;
	}
</style>
