// Human-readable descriptions of RubricEdits (for proposal cards).

import type { Criterion, Rubric, RubricEdit, ScoreLevel } from '#lib/types';

export type EditField = { name: string; old?: string; new: string };
export type EditRow = {
	kind: 'add' | 'remove' | 'change';
	title: string;
	fields: EditField[];
};

const fieldNames: Record<string, string> = {
	name: 'Name',
	description: 'Description',
	context: 'Context',
	title: 'Title',
	weight: 'Weight',
	scaleMin: 'Scale min',
	scaleMax: 'Scale max',
	levels: 'Levels',
	levelsMode: 'Performance levels',
	defaultLevels: 'Default levels',
	order: 'Order',
	parentId: 'Section'
};

export function levelsText(levels: ScoreLevel[] | undefined): string {
	if (!levels?.length) return '(none)';
	return levels
		.toSorted((a, b) => a.score - b.score)
		.map((l) => `${l.score} ${l.label}${l.descriptor ? ` — ${l.descriptor}` : ''}`)
		.join('\n');
}

const modeText = (m: unknown) =>
	m === 'inherit' ? 'Rubric defaults' : m === 'custom' ? 'Custom levels' : str(m);

function str(v: unknown): string {
	if (v === null || v === undefined || v === '') return '(empty)';
	if (typeof v === 'string') return v;
	if (typeof v === 'number' || typeof v === 'boolean') return String(v);
	return JSON.stringify(v);
}

export function describeEdit(e: RubricEdit, rubric: Rubric | null, criteria: Criterion[]): EditRow {
	const crit = (id: string) => criteria.find((c) => c.id === id);
	const critName = (id: string | null | undefined) =>
		id ? (crit(id)?.title ?? 'unknown criterion') : 'top level';

	switch (e.op) {
		case 'update_rubric':
			return {
				kind: 'change',
				title: 'Update rubric',
				fields: Object.entries(e.patch).map(([k, v]) =>
					k === 'defaultLevels'
						? {
								name: 'Default levels',
								old: rubric ? levelsText(rubric.defaultLevels) : undefined,
								new: levelsText(v as ScoreLevel[])
							}
						: {
								name: fieldNames[k] ?? k,
								old: rubric ? str(rubric[k as keyof Rubric]) : undefined,
								new: str(v)
							}
				)
			};
		case 'add_rubric_assumption':
			return { kind: 'add', title: 'Add rubric assumption', fields: [{ name: '', new: e.text }] };
		case 'remove_rubric_assumption': {
			const a = rubric?.assumptions.find((x) => x.id === e.assumptionId);
			return {
				kind: 'remove',
				title: 'Remove rubric assumption',
				fields: [{ name: '', new: a?.text ?? '(assumption no longer exists)' }]
			};
		}
		case 'add_criterion': {
			const c = e.criterion;
			const fields: EditField[] = [];
			if (c.parentId) fields.push({ name: 'Section', new: critName(c.parentId) });
			if (c.description) fields.push({ name: 'Description', new: c.description });
			if (c.weight !== undefined) fields.push({ name: 'Weight', new: String(c.weight) });
			if (c.scaleMin !== undefined || c.scaleMax !== undefined)
				fields.push({ name: 'Scale', new: `${c.scaleMin ?? '?'}–${c.scaleMax ?? '?'}` });
			if (c.levels?.length) fields.push({ name: 'Levels', new: levelsText(c.levels) });
			return { kind: 'add', title: `Add criterion “${c.title}”`, fields };
		}
		case 'update_criterion': {
			const c = crit(e.criterionId);
			return {
				kind: 'change',
				title: `Update “${critName(e.criterionId)}”`,
				fields: Object.entries(e.patch).map(([k, v]) => {
					if (k === 'levels')
						return {
							name: 'Levels',
							old: c ? levelsText(c.levels) : undefined,
							new: levelsText(v as ScoreLevel[])
						};
					if (k === 'levelsMode')
						return {
							name: 'Performance levels',
							old: c ? modeText(c.levelsMode) : undefined,
							new:
								v === 'inherit' && c?.levelsMode === 'custom'
									? 'Rubric defaults (custom levels discarded)'
									: modeText(v)
						};
					if (k === 'parentId')
						return {
							name: 'Section',
							old: c ? critName(c.parentId) : undefined,
							new: critName(v as string | null)
						};
					return {
						name: fieldNames[k] ?? k,
						old: c ? str(c[k as keyof Criterion]) : undefined,
						new: str(v)
					};
				})
			};
		}
		case 'clone_criterion': {
			const n = criteria.filter((x) => x.parentId === e.criterionId).length;
			const fields: EditField[] = [];
			if (e.title) fields.push({ name: 'Title', new: e.title });
			if (n) {
				const all = (id: string): number =>
					criteria.filter((x) => x.parentId === id).reduce((t, x) => t + 1 + all(x.id), 0);
				fields.push({ name: 'Includes', new: `${all(e.criterionId)} sub-criteria` });
			}
			return { kind: 'add', title: `Duplicate “${critName(e.criterionId)}”`, fields };
		}
		case 'remove_criterion':
			return {
				kind: 'remove',
				title: `Remove criterion “${critName(e.criterionId)}”`,
				fields: []
			};
		case 'add_criterion_assumption':
			return {
				kind: 'add',
				title: `Add assumption to “${critName(e.criterionId)}”`,
				fields: [{ name: '', new: e.text }]
			};
		case 'remove_criterion_assumption': {
			const a = crit(e.criterionId)?.assumptions.find((x) => x.id === e.assumptionId);
			return {
				kind: 'remove',
				title: `Remove assumption from “${critName(e.criterionId)}”`,
				fields: [{ name: '', new: a?.text ?? '(assumption no longer exists)' }]
			};
		}
		case 'set_measures': {
			const c = crit(e.criterionId);
			return {
				kind: 'change',
				title: `Set measures for “${critName(e.criterionId)}”`,
				fields: [
					{
						name: 'Measures',
						old: c
							? c.measures.map((m, i) => `${i + 1}. ${m.question}`).join('\n') || '(none)'
							: undefined,
						new: e.measures.map((m, i) => `${i + 1}. ${m.question}`).join('\n') || '(none)'
					}
				]
			};
		}
	}
}
