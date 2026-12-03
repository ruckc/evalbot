<script lang="ts">
	import { Badge, Button, Card, Tag, Text, TextDiff, toasts } from '@ruckc/truss-ui';
	import SafeMarkdown from './SafeMarkdown.svelte';
	import { api, errorMessage } from '#lib/client/api';
	import { describeEdit } from '#lib/client/describe';
	import type { RubricLive } from '#lib/client/live.svelte';
	import type { EditProposal } from '#lib/types';

	let { proposal, live }: { proposal: EditProposal; live: RubricLive } = $props();

	let busy = $state<'apply' | 'reject' | null>(null);
	let outcome = $state<string | null>(null);

	const rows = $derived(proposal.edits.map((e) => describeEdit(e, live.rubric, live.criteria)));
	const pending = $derived(proposal.status === 'pending');

	async function apply() {
		busy = 'apply';
		try {
			const r = await api.applyProposal(proposal.id);
			const n = r.affectedCriterionIds.length;
			outcome = `${n} ${n === 1 ? 'criterion' : 'criteria'} changed, ${r.regradeQueued} regrade${r.regradeQueued === 1 ? '' : 's'} queued`;
			toasts.success(`Applied: ${outcome}`);
			live.proposals = {
				...live.proposals,
				[proposal.id]: {
					...proposal,
					status: 'applied',
					affectedCriterionIds: r.affectedCriterionIds
				}
			};
			live.scheduleCriteria();
			live.scheduleResults();
		} catch (e) {
			toasts.danger(`Could not apply: ${errorMessage(e)}`);
		} finally {
			busy = null;
		}
	}

	async function reject() {
		busy = 'reject';
		try {
			await api.rejectProposal(proposal.id);
			live.proposals = { ...live.proposals, [proposal.id]: { ...proposal, status: 'rejected' } };
		} catch (e) {
			toasts.danger(`Could not reject: ${errorMessage(e)}`);
		} finally {
			busy = null;
		}
	}

	const kindIcon = { add: 'plus', remove: 'minus', change: 'edit' } as const;
	const kindIntent = { add: 'success', remove: 'danger', change: 'primary' } as const;
</script>

<Card padding="sm" elevation={1}>
	{#snippet header()}
		<div class="head">
			<strong>{proposal.summary || 'Proposed rubric changes'}</strong>
			<Badge
				status={proposal.status}
				statusMap={{ pending: 'warning', applied: 'success', rejected: 'neutral' }}
			>
				{proposal.status}
			</Badge>
		</div>
	{/snippet}
	<div class="body">
		{#if proposal.rationale}
			<div class="rationale"><SafeMarkdown text={proposal.rationale} headingOffset={3} /></div>
		{/if}
		<ol class="edits">
			{#each rows as row, i (i)}
				<li>
					<div class="title">
						<Tag size="sm" intent={kindIntent[row.kind]} icon={kindIcon[row.kind]}>{row.kind}</Tag>
						<span>{row.title}</span>
					</div>
					{#each row.fields as f, j (j)}
						<div class="field" class:noname={!f.name}>
							{#if f.name}<span class="fname">{f.name}</span>{/if}
							<div class="fval">
								{#if pending && f.old !== undefined && f.old !== f.new}
									<TextDiff old={f.old} new={f.new} />
								{:else}
									{f.new}
								{/if}
							</div>
						</div>
					{/each}
				</li>
			{/each}
		</ol>
		{#if outcome || (proposal.status === 'applied' && proposal.affectedCriterionIds.length)}
			<Text size="sm" tone="success">
				{outcome ??
					`${proposal.affectedCriterionIds.length} criteria changed; affected cells are being regraded`}
			</Text>
		{/if}
	</div>
	{#snippet actions()}
		{#if pending}
			<Button
				size="sm"
				variant="filled"
				intent="success"
				icon="tick"
				loading={busy === 'apply'}
				disabled={busy !== null}
				onclick={apply}
			>
				Accept
			</Button>
			<Button
				size="sm"
				variant="outlined"
				icon="cross"
				loading={busy === 'reject'}
				disabled={busy !== null}
				onclick={reject}
			>
				Reject
			</Button>
		{/if}
	{/snippet}
</Card>

<style>
	.head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--tr-space-2);
	}
	.body {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		font-size: var(--tr-text-sm);
	}
	.rationale {
		color: var(--tr-on-surface-variant);
	}
	.edits {
		margin: 0;
		padding: 0;
		list-style: none;
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
	}
	.edits > li {
		border-left: 2px solid var(--tr-outline-variant);
		padding-left: var(--tr-space-2);
	}
	.title {
		display: flex;
		align-items: center;
		gap: var(--tr-space-2);
		font-weight: 600;
	}
	.field {
		display: grid;
		grid-template-columns: auto 1fr;
		gap: var(--tr-space-2);
		margin-top: var(--tr-space-1);
	}
	.field.noname {
		grid-template-columns: 1fr;
	}
	.fname {
		color: var(--tr-on-surface-variant);
		font-size: var(--tr-text-xs);
		padding-top: 2px;
	}
	.fval {
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
</style>
