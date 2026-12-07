<script lang="ts">
	import {
		Button,
		Callout,
		Dialog,
		Input,
		NumberInput,
		PasswordInput,
		Select,
		Tag,
		Text,
		toasts
	} from '@ruckc/truss-ui';
	import { untrack } from 'svelte';
	import {
		api,
		errorMessage,
		type ProviderTestResult,
		type StructuredOutputMode
	} from '#lib/client/api';
	import {
		LOCAL_BASE_URL,
		defaultProviderLabel,
		envVar,
		providerKinds,
		structuredOutputOptions
	} from '#lib/client/providers';
	import type { ProviderKind, PublicProviderConfig } from '#lib/types';

	let {
		open = $bindable(false),
		provider,
		onsaved
	}: {
		open?: boolean;
		/** Existing provider to edit; undefined creates a new one. */
		provider?: PublicProviderConfig;
		/** Called after a save. `created` is true for a new provider (already connected). */
		onsaved?: (p: PublicProviderConfig, created: boolean) => void;
	} = $props();

	let kind = $state<ProviderKind>('anthropic');
	let label = $state('');
	let labelTouched = $state(false);
	let baseUrl = $state('');
	let apiKey = $state('');
	let clearKey = $state(false);
	let maxConcurrency = $state<number | null>(4);
	let concurrencyTouched = $state(false);
	let structuredOutput = $state<StructuredOutputMode>('auto');
	/** Document budget in characters; empty = the provider kind's default. */
	let maxDocChars = $state<number | null>(null);
	let saving = $state(false);
	let error = $state<string | null>(null);
	let testing = $state(false);
	let testResult = $state<ProviderTestResult | null>(null);

	let wasOpen = false;
	$effect(() => {
		if (open && !wasOpen) untrack(reset);
		wasOpen = open;
	});

	function reset() {
		const p = provider;
		kind = p?.kind ?? 'anthropic';
		label = p?.label ?? defaultProviderLabel[kind];
		labelTouched = !!p;
		baseUrl = p?.baseUrl ?? '';
		apiKey = '';
		clearKey = false;
		maxConcurrency = p?.maxConcurrency ?? defaultConcurrency(kind);
		concurrencyTouched = !!p;
		structuredOutput = p?.structuredOutput ?? 'auto';
		maxDocChars = p?.maxDocChars ?? null;
		error = null;
		testResult = null;
	}

	function defaultConcurrency(k: ProviderKind) {
		return k === 'openai-compatible' ? 1 : 4;
	}

	function onKind(k: ProviderKind) {
		if (!labelTouched) label = defaultProviderLabel[k];
		if (!concurrencyTouched) maxConcurrency = defaultConcurrency(k);
		if (k === 'openai-compatible' && !baseUrl) baseUrl = LOCAL_BASE_URL;
		else if (k !== 'openai-compatible' && baseUrl === LOCAL_BASE_URL) baseUrl = '';
		testResult = null;
	}

	const isLocal = $derived(kind === 'openai-compatible');
	const keyHint = $derived.by(() => {
		if (isLocal) return 'Usually not needed for local servers.';
		if (provider?.hasApiKey && !clearKey) return 'A key is stored. Leave blank to keep it.';
		if (provider?.usesEnvKey) return `Using the ${envVar[kind]} environment variable.`;
		return envVar[kind] ? `Leave blank to use the ${envVar[kind]} environment variable.` : '';
	});

	async function testConnection() {
		error = null;
		if (isLocal && !baseUrl.trim()) {
			error = 'A base URL is required for OpenAI-compatible servers.';
			return;
		}
		testing = true;
		testResult = null;
		try {
			const unchanged =
				!!provider && !apiKey.trim() && !clearKey && (baseUrl.trim() || null) === provider.baseUrl;
			if (provider && unchanged) {
				// Test the saved configuration (uses the stored key) and refresh its model list.
				const r = await api.connectProvider(provider.id);
				testResult = {
					ok: r.ok,
					latencyMs: r.latencyMs,
					error: r.error,
					models: r.provider?.availableModels
				};
				if (r.provider) onsaved?.(r.provider, false);
			} else {
				testResult = await api.testProviderDraft({
					kind,
					baseUrl: baseUrl.trim() || null,
					...(apiKey.trim() ? { apiKey: apiKey.trim() } : {})
				});
			}
		} catch (e) {
			testResult = { ok: false, latencyMs: 0, error: errorMessage(e) };
		} finally {
			testing = false;
		}
	}

	async function save(e: SubmitEvent) {
		e.preventDefault();
		if (!label.trim()) {
			error = 'A label is required.';
			return;
		}
		if (isLocal && !baseUrl.trim()) {
			error = 'A base URL is required for OpenAI-compatible servers.';
			return;
		}
		saving = true;
		error = null;
		const parallel = Math.min(32, Math.max(1, Math.round(maxConcurrency ?? 1)));
		const key = apiKey.trim() ? { apiKey: apiKey.trim() } : clearKey ? { apiKey: null } : {};
		const so = isLocal ? { structuredOutput } : {};
		const docChars = maxDocChars ? Math.round(maxDocChars) : null;
		try {
			if (provider) {
				const saved = await api.updateProvider(provider.id, {
					label: label.trim(),
					baseUrl: baseUrl.trim() || null,
					maxConcurrency: parallel,
					maxDocChars: docChars,
					...so,
					...key
				});
				toasts.success(`Saved ${saved.label}`);
				onsaved?.(saved, false);
			} else {
				let saved = await api.createProvider({
					label: label.trim(),
					kind,
					baseUrl: baseUrl.trim() || null,
					maxConcurrency: parallel,
					maxDocChars: docChars,
					...so,
					...key
				});
				try {
					const r = await api.connectProvider(saved.id);
					if (r.provider) saved = r.provider;
					if (r.ok) toasts.success(`Connected to ${saved.label}`);
					else toasts.warning(`Added ${saved.label}, but connecting failed: ${r.error ?? ''}`);
				} catch (err) {
					toasts.warning(`Added ${saved.label}, but connecting failed: ${errorMessage(err)}`);
				}
				onsaved?.(saved, true);
			}
			open = false;
		} catch (err) {
			error = errorMessage(err);
		} finally {
			saving = false;
		}
	}
</script>

<Dialog bind:open title={provider ? `Edit provider: ${provider.label}` : 'Add provider'} size="md">
	<form id="provider-form" class="form" onsubmit={save}>
		{#if error}<Callout intent="danger">{error}</Callout>{/if}
		<Select
			label="Kind"
			options={providerKinds}
			bind:value={kind}
			onchange={(k) => onKind(k)}
			disabled={!!provider}
		/>
		<Input
			label="Label"
			bind:value={label}
			oninput={() => (labelTouched = true)}
			placeholder="e.g. Anthropic, Ollama on Windows host"
			required
		/>
		{#if isLocal}
			<Input
				label="Base URL"
				bind:value={baseUrl}
				placeholder={LOCAL_BASE_URL}
				hint="The server's OpenAI-compatible endpoint (Ollama, vLLM, LM Studio, llama.cpp). From WSL2, a server running on Windows is usually reachable at the Windows host IP (e.g. `ip route | grep default`) or via mirrored networking at localhost — and must listen on 0.0.0.0, not 127.0.0.1."
				mono
				required
			/>
		{:else}
			<Input
				label="Base URL (optional)"
				bind:value={baseUrl}
				placeholder="Default endpoint"
				hint="Only set this to route through a proxy or gateway."
				mono
			/>
		{/if}
		<PasswordInput
			label="API key"
			bind:value={apiKey}
			hint={keyHint}
			autocomplete="off"
			placeholder={provider?.hasApiKey && !clearKey ? '•••••••• (stored)' : ''}
		/>
		{#if provider?.hasApiKey || (provider?.usesEnvKey && !isLocal)}
			<div class="keyrow">
				{#if provider?.hasApiKey}
					<Tag size="sm" intent={clearKey ? 'warning' : 'success'} icon="key">
						{clearKey ? 'Stored key will be removed' : 'Key stored'}
					</Tag>
					<Button size="sm" variant="minimal" onclick={() => (clearKey = !clearKey)}>
						{clearKey ? 'Keep stored key' : 'Remove stored key'}
					</Button>
				{:else}
					<Tag size="sm" intent="primary" icon="key">Using env var</Tag>
				{/if}
			</div>
		{/if}
		<NumberInput
			label="Max parallel calls"
			bind:value={maxConcurrency}
			onchange={() => (concurrencyTouched = true)}
			min={1}
			max={32}
			step={1}
			allowEmpty={false}
			hint="Shared by every judge using this provider. Use 1 for a local GPU server; raise for hosted APIs within your rate limits."
		/>
		<NumberInput
			label="Max document size (characters)"
			bind:value={maxDocChars}
			min={10000}
			max={20000000}
			step={10000}
			placeholder={kind === 'openai-compatible' ? '90000 (default)' : 'provider default'}
			hint="Submissions longer than this are cut at the end before judges see them (about 4 characters per token). Set it from the model's context window minus the output cap and prompts: e.g. 2800000 for a 1M-token model, 320000 for 128k. Empty uses the default (90,000 for OpenAI-compatible servers)."
		/>
		{#if isLocal}
			<Select
				label="Structured output"
				options={structuredOutputOptions}
				bind:value={structuredOutput}
			/>
			<Text size="xs" tone="muted">
				{structuredOutputOptions.find((o) => o.value === structuredOutput)?.description}
			</Text>
		{/if}
		<div class="test">
			<Button variant="outlined" icon="zap" loading={testing} onclick={testConnection}>
				Test connection
			</Button>
			{#if testResult}
				{#if testResult.ok}
					<Tag size="sm" intent="success" icon="success">
						OK · {testResult.latencyMs} ms
						{#if testResult.models}· {testResult.models.length} models{/if}
					</Tag>
				{:else}
					<Tag size="sm" intent="danger" icon="error">Failed</Tag>
				{/if}
			{/if}
		</div>
		{#if testResult && !testResult.ok && testResult.error}
			<Text as="div" size="xs" tone="danger" wrap="anywhere">{testResult.error}</Text>
		{/if}
		{#if !provider}
			<Text size="xs" tone="muted">
				After saving, EvalBot connects and lists the provider's models so you can choose which to
				expose for judges.
			</Text>
		{/if}
	</form>
	{#snippet footer()}
		<Button variant="minimal" onclick={() => (open = false)}>Cancel</Button>
		<Button variant="filled" intent="primary" type="submit" form="provider-form" loading={saving}>
			{provider ? 'Save' : 'Save & connect'}
		</Button>
	{/snippet}
</Dialog>

<style>
	.form {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
	}
	.keyrow,
	.test {
		display: flex;
		align-items: center;
		gap: var(--tr-space-2);
		flex-wrap: wrap;
	}
</style>
