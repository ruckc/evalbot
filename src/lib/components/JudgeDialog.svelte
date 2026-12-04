<script lang="ts">
	import {
		Button,
		Callout,
		Cluster,
		Dialog,
		Input,
		NumberInput,
		RadioGroup,
		Select,
		Stack,
		Switch,
		Tabs,
		Tag,
		Text,
		Textarea,
		toasts
	} from '@ruckc/truss-ui';
	import { untrack } from 'svelte';
	import { api, errorMessage } from '#lib/client/api';
	import { findPreset, matchesPreset } from '#lib/client/personas';
	import { formatContext, kindLabel, modelName } from '#lib/client/providers';
	import { DEFAULT_PERSONA, PERSONA_PRESETS, STANCES, presetPersona } from '#lib/personas';
	import type {
		JudgePersona,
		JudgeStance,
		PublicJudgeConfig,
		PublicProviderConfig
	} from '#lib/types';

	let {
		open = $bindable(false),
		judge,
		providers = [],
		onsaved
	}: {
		open?: boolean;
		/** Existing judge to edit; undefined creates a new one. */
		judge?: PublicJudgeConfig;
		providers?: PublicProviderConfig[];
		onsaved?: (j: PublicJudgeConfig) => void;
	} = $props();

	let tab = $state('model');
	let label = $state('');
	let labelTouched = $state(false);
	let providerId = $state<string | undefined>(undefined);
	let model = $state<string | undefined>(undefined);
	let temperature = $state<number | null>(0);
	let enabled = $state(true);
	let batchCriteria = $state(false);
	/** Empty (null) → the client's default cap. */
	let maxOutputTokens = $state<number | null>(null);
	let saving = $state(false);
	let error = $state<string | null>(null);

	// Persona
	let presetId = $state<string | null>(DEFAULT_PERSONA.presetId);
	let role = $state('');
	let stance = $state<JudgeStance>('balanced');
	let focus = $state('');
	let instructions = $state('');

	/** Providers that have exposed models (plus the edited judge's own provider). */
	const usable = $derived(
		providers.filter((p) => p.exposedModels.length > 0 || p.id === judge?.providerId)
	);
	const provider = $derived(providers.find((p) => p.id === providerId));

	const persona = $derived<JudgePersona>({
		presetId,
		role: role.trim(),
		stance,
		focus: focus.trim(),
		instructions: instructions.trim()
	});
	const preset = $derived(findPreset(presetId));
	const isCustom = $derived(!matchesPreset(persona));

	/** "<model name> · <preset name>" */
	const suggestedLabel = $derived(
		model ? `${modelName(provider, model)} · ${preset?.name ?? 'Custom'}` : ''
	);

	let wasOpen = false;
	$effect(() => {
		if (open && !wasOpen) untrack(reset);
		wasOpen = open;
	});

	// Keep the suggested label in sync until the user edits it.
	$effect(() => {
		const s = suggestedLabel;
		if (!untrack(() => labelTouched)) label = s;
	});

	function setPersona(p: JudgePersona) {
		presetId = p.presetId;
		role = p.role;
		stance = p.stance;
		focus = p.focus;
		instructions = p.instructions;
	}

	function reset() {
		const j = judge;
		error = null;
		tab = 'model';
		temperature = j?.temperature ?? 0;
		enabled = j?.enabled ?? true;
		batchCriteria = j?.batchCriteria ?? false;
		maxOutputTokens = j?.maxOutputTokens ?? null;
		setPersona(j?.persona ?? DEFAULT_PERSONA);
		if (j) {
			label = j.label;
			labelTouched = true;
			providerId = j.providerId;
			model = j.model;
		} else {
			label = '';
			labelTouched = false;
			model = undefined;
			providerId = usable.length === 1 ? usable[0].id : undefined;
			if (providerId) onProvider(providerId);
			label = suggestedLabel;
		}
	}

	function onProvider(id: string) {
		const p = providers.find((x) => x.id === id);
		if (!p) return;
		if (!model || !p.exposedModels.includes(model))
			model = p.exposedModels.length === 1 ? p.exposedModels[0] : undefined;
	}

	function onPreset(id: string) {
		setPersona(presetPersona(id));
	}

	const providerOptions = $derived(
		usable.map((p) => ({
			value: p.id,
			label: p.label,
			description: `${kindLabel[p.kind]} · ${p.exposedModels.length} model${p.exposedModels.length === 1 ? '' : 's'}`
		}))
	);
	const modelOptions = $derived.by(() => {
		const p = provider;
		if (!p) return [];
		const ids = [...p.exposedModels];
		if (judge && judge.providerId === p.id && !ids.includes(judge.model)) ids.unshift(judge.model);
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
	const presetOptions = PERSONA_PRESETS.map((p) => ({
		value: p.id,
		label: p.name,
		description: p.summary
	}));
	const stanceOptions = STANCES.map((s) => ({
		value: s.value,
		label: s.label,
		description: s.description
	}));

	async function save(e: SubmitEvent) {
		e.preventDefault();
		if (!providerId || !model) {
			tab = 'model';
			error = 'Choose a provider and a model.';
			return;
		}
		const finalLabel = label.trim() || suggestedLabel || modelName(provider, model);
		saving = true;
		error = null;
		const body = {
			label: finalLabel,
			providerId,
			model,
			temperature: temperature ?? 0,
			enabled,
			batchCriteria,
			maxOutputTokens: maxOutputTokens ? Math.round(maxOutputTokens) : null,
			persona
		};
		try {
			if (judge) {
				const { judge: saved, staleCells } = await api.updateJudge(judge.id, body);
				toasts.success(`Saved ${saved.label}`);
				if (staleCells > 0)
					toasts.warning(
						`${staleCells} graded cell${staleCells === 1 ? ' is' : 's are'} now outdated for ${saved.label}. Use Regrade stale on each rubric's Submissions tab.`,
						10000
					);
				onsaved?.(saved);
			} else {
				const saved = await api.createJudge(body);
				toasts.success(`Added ${saved.label}`);
				onsaved?.(saved);
			}
			open = false;
		} catch (err) {
			error = errorMessage(err);
		} finally {
			saving = false;
		}
	}
</script>

<Dialog bind:open title={judge ? `Edit judge: ${judge.label}` : 'Add judge'} size="lg">
	<Stack as="form" id="judge-form" gap={3} onsubmit={save}>
		{#if error}<Callout intent="danger">{error}</Callout>{/if}
		<Tabs
			bind:value={tab}
			label="Judge settings"
			tabs={[
				{ id: 'model', label: 'Model', icon: 'cog' },
				{ id: 'persona', label: 'Persona', icon: 'user' }
			]}
		>
			{#snippet panel(id)}
				<div class="panel">
					{#if id === 'model'}
						<Stack gap={3}>
							<Select
								label="Provider"
								placeholder="Choose a provider"
								options={providerOptions}
								bind:value={providerId}
								onchange={(v) => onProvider(v)}
							/>
							<Select
								label="Model"
								placeholder={provider ? 'Choose a model' : 'Choose a provider first'}
								options={modelOptions}
								bind:value={model}
								disabled={!provider}
								searchable={modelOptions.length > 8}
							/>
							<Input
								label="Label"
								bind:value={label}
								oninput={() => (labelTouched = true)}
								placeholder={suggestedLabel || 'e.g. Claude · Technical SME'}
								hint="Defaults to the model and persona names."
							/>
							<NumberInput
								label="Temperature"
								bind:value={temperature}
								min={0}
								max={1}
								step={0.1}
								hint="0 is most consistent"
							/>
							<Switch
								label="Enabled"
								description="Enabled judges grade every cell"
								bind:checked={enabled}
							/>
							<Switch
								label="Grade all criteria in one request"
								description="Sends each submission once with every queued criterion, instead of once per criterion: far fewer input tokens. A criterion re-graded on its own still gets its own request."
								bind:checked={batchCriteria}
							/>
							<NumberInput
								label="Max output tokens"
								bind:value={maxOutputTokens}
								min={256}
								step={1000}
								placeholder="16000"
								hint="Empty uses the default (16000). Raise it when grading many criteria in one request; the document plus this cap must fit the model's context window."
							/>
						</Stack>
					{:else}
						<Stack gap={3}>
							<Text size="sm" tone="muted">
								The rubric and measures are authoritative — a persona changes perspective and
								evidentiary bar, not what is measured.
							</Text>
							<Select
								label="Start from a preset"
								options={presetOptions}
								value={presetId ?? undefined}
								placeholder="Choose a preset"
								onchange={(v) => onPreset(v)}
							/>
							{#if isCustom}
								<Cluster gap={2} align="center">
									<Tag size="sm" intent="accent" icon="edit">
										{preset ? `Custom (based on ${preset.name})` : 'Custom'}
									</Tag>
									{#if preset}
										<Button
											size="sm"
											variant="minimal"
											icon="undo"
											onclick={() => onPreset(preset.id)}
										>
											Reset to preset
										</Button>
									{/if}
								</Cluster>
							{/if}
							<Input
								label="Role"
								bind:value={role}
								placeholder="e.g. Compliance reviewer focused on requirements and risk"
								hint="Who the judge is. Empty = a generic impartial evaluator."
							/>
							<RadioGroup label="Stance" options={stanceOptions} bind:value={stance} />
							<Textarea
								label="Focus"
								bind:value={focus}
								rows={2}
								autosize
								maxRows={4}
								placeholder="e.g. schedule realism, staffing levels"
								hint="Aspects to scrutinize most closely."
							/>
							<Textarea
								label="Additional instructions"
								bind:value={instructions}
								rows={3}
								autosize
								maxRows={8}
								hint="Appended to the judge's system prompt."
							/>
						</Stack>
					{/if}
				</div>
			{/snippet}
		</Tabs>
	</Stack>
	{#snippet footer()}
		<Button variant="minimal" onclick={() => (open = false)}>Cancel</Button>
		<Button variant="filled" intent="primary" type="submit" form="judge-form" loading={saving}>
			{judge ? 'Save' : 'Add judge'}
		</Button>
	{/snippet}
</Dialog>

<style>
	.panel {
		padding-top: var(--tr-space-3);
		min-width: 0;
	}
</style>
