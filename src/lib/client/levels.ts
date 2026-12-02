// Performance-level helpers shared by the rubric defaults editor and the criterion editor.

import type { ScoreLevel } from '#lib/types';

/** A level being edited: the score input can be empty. */
export type DraftLevel = { score: number | null; label: string; descriptor: string };

export type LevelIssues = {
	/** Problem with the set as a whole (count). */
	list?: string;
	/** Per-row problems, same index as the levels. */
	rows: { score?: string; label?: string }[];
	ok: boolean;
};

export const MIN_LEVELS = 2;
export const MAX_LEVELS = 11;

export function toDraftLevels(levels: ScoreLevel[]): DraftLevel[] {
	return levels.toSorted((a, b) => a.score - b.score).map((l) => ({ ...l }));
}

/** Trimmed and sorted by score (for saving / comparing). Assumes valid scores. */
export function normalizeLevels(levels: DraftLevel[]): ScoreLevel[] {
	return levels
		.map((l) => ({
			score: Number(l.score),
			label: l.label.trim(),
			descriptor: l.descriptor.trim()
		}))
		.sort((a, b) => a.score - b.score);
}

export function sameLevels(a: ScoreLevel[], b: ScoreLevel[]): boolean {
	return (
		JSON.stringify(normalizeLevels(a)) === JSON.stringify(normalizeLevels(b.map((l) => ({ ...l }))))
	);
}

/**
 * Unique integer scores and non-empty labels; with `countRule`, 2–11 levels.
 */
export function validateLevels(levels: DraftLevel[], countRule = true): LevelIssues {
	const rows: LevelIssues['rows'] = levels.map(() => ({}));
	const seen = new Map<number, number>();
	levels.forEach((l, i) => {
		if (l.score === null || !Number.isFinite(l.score)) rows[i].score = 'Required';
		else if (!Number.isInteger(l.score)) rows[i].score = 'Whole number';
		else if (seen.has(l.score)) {
			rows[i].score = 'Duplicate';
			const first = seen.get(l.score) ?? i;
			rows[first].score ??= 'Duplicate';
		} else seen.set(l.score, i);
		if (!l.label.trim()) rows[i].label = 'Required';
	});
	let list: string | undefined;
	if (countRule && (levels.length < MIN_LEVELS || levels.length > MAX_LEVELS))
		list = `Use between ${MIN_LEVELS} and ${MAX_LEVELS} levels (currently ${levels.length}).`;
	const ok = !list && rows.every((r) => !r.score && !r.label);
	return { list, rows, ok };
}

export function levelsRange(levels: { score: number | null }[]): { min: number; max: number } {
	const scores = levels.map((l) => l.score).filter((s): s is number => s !== null);
	if (!scores.length) return { min: 0, max: 4 };
	return { min: Math.min(...scores), max: Math.max(...scores) };
}

/** One level per integer between min and max, labelled on a generic five-step ladder. */
export function fillLevels(min: number, max: number): DraftLevel[] {
	const names = ['Unacceptable', 'Marginal', 'Acceptable', 'Good', 'Outstanding'];
	const out: DraftLevel[] = [];
	for (let s = min; s <= max; s++) {
		const i = max === min ? 0 : Math.round(((s - min) / (max - min)) * (names.length - 1));
		out.push({ score: s, label: names[i], descriptor: '' });
	}
	return out;
}
