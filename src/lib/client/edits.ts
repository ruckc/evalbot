// Shared "apply rubric edits from the editor" flow with the stale-grades notice.

import { toasts } from '@ruckc/truss-ui';
import { api, errorMessage } from './api';
import type { RubricLive } from './live.svelte';
import type { RubricEdit } from '#lib/types';

/** An assumption being edited: `id === null` means not yet saved. */
export type DraftAssumption = { id: string | null; text: string; source?: 'user' | 'chat' };

export async function saveEdits(
	live: RubricLive,
	edits: RubricEdit[],
	summary: string,
	opts: { quiet?: boolean } = {}
) {
	if (edits.length === 0) return null;
	try {
		const r = await api.applyEdits(live.id, edits, summary);
		if (r.rubric) live.rubric = r.rubric;
		if (r.criteria) live.criteria = r.criteria;
		else await live.refreshCriteria();
		live.scheduleResults(300);

		const affected = r.affectedCriterionIds ?? [];
		// Only criteria that already have grades actually became stale.
		const graded = new Set(
			(live.matrix?.cells ?? []).filter((c) => c.grades.length > 0).map((c) => c.criterionId)
		);
		const stale = affected.filter((id) => graded.has(id));
		if (stale.length > 0) {
			toasts.push(
				`Saved. ${stale.length} ${stale.length === 1 ? 'criterion has' : 'criteria have'} outdated grades.`,
				{
					intent: 'warning',
					timeout: 15000,
					action: {
						label: 'Regrade affected',
						run: async () => {
							const g = await api.grade(live.id, { criterionIds: stale });
							toasts.success(`${g.queued} regrade${g.queued === 1 ? '' : 's'} queued`);
						},
						errorMessage: (e) => `Could not queue regrades: ${errorMessage(e)}`
					}
				}
			);
		} else if (!opts.quiet) {
			toasts.success('Saved');
		}
		return r;
	} catch (e) {
		toasts.danger(`Could not save: ${errorMessage(e)}`);
		return null;
	}
}

export function defaultLevels(min: number, max: number) {
	const names = ['Unacceptable', 'Marginal', 'Acceptable', 'Good', 'Outstanding'];
	const out = [];
	for (let s = min; s <= max; s++) {
		const i = max === min ? 0 : Math.round(((s - min) / (max - min)) * (names.length - 1));
		out.push({ score: s, label: names[i], descriptor: '' });
	}
	return out;
}
