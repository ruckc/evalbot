<script lang="ts">
	import { Button, Callout, Tag, toasts } from '@ruckc/truss-ui';
	import { ChatComposer, ChatMessage, ChatStatus, ChatThread } from '@ruckc/truss-chat';
	import { resolve } from '$app/paths';
	import ProposalCard from './ProposalCard.svelte';
	import SafeMarkdown from './SafeMarkdown.svelte';
	import { errorMessage } from '#lib/client/api';
	import { getRubricLive } from '#lib/client/live.svelte';
	import type { ChatMessage as Msg, EditProposal } from '#lib/types';

	const getLive = getRubricLive();
	const live = $derived(getLive());

	let draft = $state('');
	let composer = $state<ReturnType<typeof ChatComposer>>();

	const streamingIds = $derived(
		Object.keys(live.streaming).filter((id) => !live.messages.some((m) => m.id === id))
	);
	const lastAssistant = $derived(live.messages.findLast((m) => m.role === 'assistant'));
	const openQuestions = $derived(
		lastAssistant && live.messages.at(-1)?.id === lastAssistant.id && !live.chatBusy
			? lastAssistant.questions
			: []
	);
	const noAssistant = $derived(!live.assistantConfigured);

	function proposalsFor(m: Msg): EditProposal[] {
		return Object.values(live.proposals)
			.filter((p) => p.messageId === m.id || m.proposalIds.includes(p.id))
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	}

	async function send(text: string) {
		try {
			await live.sendChat(text);
		} catch (e) {
			toasts.danger(`Message not sent: ${errorMessage(e)}`);
			draft = text;
		}
	}

	function answer(q: string) {
		draft = `Re: “${q}”\n`;
		composer?.focus();
	}

	const starters = [
		'Which terms in my criteria are ambiguous for a grader?',
		'Suggest measurable thresholds for each criterion.',
		'What unstated assumptions should this rubric make explicit?',
		'Where do the judges disagree most, and why?'
	];
</script>

<div class="chat">
	{#if noAssistant}
		<div class="pad">
			<Callout intent="warning" title="No assistant model">
				Choose the assistant's provider and model in Settings → Assistant to refine this rubric with
				chat.
				{#snippet actions()}
					<Button size="sm" variant="tonal" icon="cog" href={`${resolve('/settings')}#assistant`}>
						Settings
					</Button>
				{/snippet}
			</Callout>
		</div>
	{/if}
	<ChatThread label="Rubric refinement conversation" class="chat-thread">
		{#if live.messages.length === 0 && streamingIds.length === 0}
			<div class="intro">
				<p>
					Ask the assistant to tighten your rubric. It can read your criteria, search the uploaded
					documents and current grades, ask clarifying questions, and propose edits you can accept
					or reject. Accepted edits regrade only the affected cells.
				</p>
				<div class="chips">
					{#each starters as s (s)}
						<Tag size="sm" variant="outlined" onclick={() => send(s)}>{s}</Tag>
					{/each}
				</div>
			</div>
		{/if}
		{#each live.messages as m (m.id)}
			{#if m.role === 'assistant'}
				<ChatMessage role="assistant" text={m.content} label="Assistant">
					{#snippet content()}<SafeMarkdown text={m.content} headingOffset={2} />{/snippet}
				</ChatMessage>
			{:else}
				<ChatMessage role="user" text={m.content} label="You" />
			{/if}
			{#each proposalsFor(m) as p (p.id)}
				<div class="proposal"><ProposalCard proposal={p} {live} /></div>
			{/each}
		{/each}
		{#each streamingIds as id (id)}
			<ChatMessage role="assistant" label="Assistant" text={live.streaming[id]} streaming typing>
				{#snippet content()}<SafeMarkdown text={live.streaming[id]} headingOffset={2} />{/snippet}
			</ChatMessage>
		{/each}
		{#if live.chatBusy && streamingIds.length === 0}
			<ChatStatus label="Thinking…" />
		{/if}
	</ChatThread>
	{#if openQuestions.length}
		<div class="questions" role="group" aria-label="Clarifying questions">
			<span class="qhead">Clarifying questions — click one to answer:</span>
			<div class="chips">
				{#each openQuestions as q (q)}
					<Tag size="sm" intent="accent" icon="help" onclick={() => answer(q)}>{q}</Tag>
				{/each}
			</div>
		</div>
	{/if}
	<div class="composer">
		<ChatComposer
			bind:this={composer}
			bind:value={draft}
			busy={live.chatBusy}
			disabled={noAssistant}
			placeholder="Ask about or refine this rubric…"
			label="Message the assistant"
			maxRows={8}
			onsend={send}
		/>
	</div>
</div>

<style>
	.chat {
		display: flex;
		flex-direction: column;
		height: 100%;
		min-height: 0;
	}
	.chat :global(.chat-thread) {
		flex: 1;
		min-height: 0;
	}
	.pad {
		padding: var(--tr-space-2) var(--tr-space-3) 0;
	}
	.intro {
		padding: var(--tr-space-3);
		color: var(--tr-on-surface-variant);
		font-size: var(--tr-text-sm);
	}
	.intro p {
		margin: 0 0 var(--tr-space-3);
	}
	.chips {
		display: flex;
		flex-wrap: wrap;
		gap: var(--tr-space-2);
	}
	.proposal {
		padding: var(--tr-space-1) 0 var(--tr-space-3);
	}
	.questions {
		border-top: 1px solid var(--tr-outline-variant);
		padding: var(--tr-space-2) var(--tr-space-3);
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
	}
	.qhead {
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
	}
	.composer {
		border-top: 1px solid var(--tr-outline-variant);
		padding: var(--tr-space-2) var(--tr-space-3);
	}
</style>
