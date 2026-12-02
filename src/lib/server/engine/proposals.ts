// Accept / reject agent proposals.
import type { EditProposal } from '#lib/types';
import * as repo from '#lib/server/repo';
import { publish } from '#lib/server/events';
import { leafCriteria } from '#lib/server/scoring';
import { compileCriterion } from './compile';
import { errorMessage } from './common';
import { enqueueGrading } from './grading';

function requirePending(proposalId: string): EditProposal {
	const p = repo.getProposal(proposalId);
	if (!p) throw new Error(`Proposal not found: ${proposalId}`);
	if (p.status !== 'pending') throw new Error(`Proposal is already ${p.status}`);
	return p;
}

/**
 * Apply a pending proposal: applyEdits (source 'chat'), mark it applied, recompile affected leaf
 * criteria whose measures became stale (unless the proposal set their measures explicitly), then
 * queue regrading of stale cells for the affected criteria.
 */
export async function applyProposal(
	proposalId: string
): Promise<{ affectedCriterionIds: string[]; regradeQueued: number; compileErrors?: string[] }> {
	const p = requirePending(proposalId);
	const res = repo.applyEdits(p.rubricId, p.edits, { summary: p.summary, source: 'chat' });
	const updated = repo.updateProposal(p.id, {
		status: 'applied',
		affectedCriterionIds: res.affectedCriterionIds
	});
	publish(p.rubricId, { type: 'proposal', proposal: updated });

	const explicit = new Set(
		p.edits.flatMap((e) => (e.op === 'set_measures' ? [e.criterionId] : []))
	);
	const affected = new Set(res.affectedCriterionIds);
	const toCompile = leafCriteria(res.criteria).filter(
		(c) => affected.has(c.id) && !explicit.has(c.id) && c.compileStatus === 'stale'
	);
	const compileErrors: string[] = [];
	for (const c of toCompile) {
		try {
			await compileCriterion(p.rubricId, c.id);
		} catch (err) {
			compileErrors.push(errorMessage(err));
		}
	}

	const existing = new Set(leafCriteria(repo.listCriteria(p.rubricId)).map((c) => c.id));
	const affectedLeaves = [...affected].filter((id) => existing.has(id));
	const { queued } = affectedLeaves.length
		? enqueueGrading(p.rubricId, { criterionIds: affectedLeaves, onlyStale: true })
		: { queued: 0 };
	return {
		affectedCriterionIds: res.affectedCriterionIds,
		regradeQueued: queued,
		...(compileErrors.length ? { compileErrors } : {})
	};
}

export function rejectProposal(proposalId: string): void {
	const p = requirePending(proposalId);
	const updated = repo.updateProposal(p.id, { status: 'rejected' });
	publish(p.rubricId, { type: 'proposal', proposal: updated });
}
