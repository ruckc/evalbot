// Performance levels: the generic defaults, rubric-default validation and inheritance helpers.
// Pure (no DB access) so db.ts migrations can use it too.
import type { ScoreLevel } from '#lib/types';

/** The generic 0–4 levels every rubric starts with (and that pre-v7 criteria were created with). */
export const DEFAULT_LEVELS: readonly ScoreLevel[] = Object.freeze([
	{
		score: 0,
		label: 'Unacceptable',
		descriptor: 'Does not address the criterion, or the response is fundamentally deficient.'
	},
	{
		score: 1,
		label: 'Marginal',
		descriptor: 'Addresses the criterion only partially; significant weaknesses or omissions.'
	},
	{
		score: 2,
		label: 'Acceptable',
		descriptor:
			'Meets the basic requirements of the criterion; weaknesses are minor and correctable.'
	},
	{
		score: 3,
		label: 'Good',
		descriptor: 'Fully meets the criterion with clear, well-supported detail and few weaknesses.'
	},
	{
		score: 4,
		label: 'Outstanding',
		descriptor:
			'Exceeds the criterion with exceptional, specific and well-substantiated detail; no weaknesses.'
	}
]);

/** Fresh deep copy of the generic 0–4 levels. */
export function genericLevels(): ScoreLevel[] {
	return copyLevels(DEFAULT_LEVELS);
}

export function copyLevels(levels: readonly ScoreLevel[]): ScoreLevel[] {
	return levels.map((l) => ({ score: l.score, label: l.label, descriptor: l.descriptor }));
}

/** Default levels for a scale: the standard 0–4 set, or generic numbered levels for other ranges. */
export function defaultLevels(scaleMin: number, scaleMax: number): ScoreLevel[] {
	if (scaleMin === 0 && scaleMax === 4) return genericLevels();
	const lo = Math.ceil(scaleMin);
	const hi = Math.floor(scaleMax);
	if (hi - lo > 10 || hi < lo)
		return [
			{ score: scaleMin, label: 'Lowest', descriptor: 'Does not meet the criterion.' },
			{ score: scaleMax, label: 'Highest', descriptor: 'Fully meets or exceeds the criterion.' }
		];
	const out: ScoreLevel[] = [];
	for (let s = lo; s <= hi; s++) out.push({ score: s, label: `Level ${s}`, descriptor: '' });
	return out;
}

/** Scale (min..max score) of a level set. */
export function levelsScale(levels: readonly ScoreLevel[]): { scaleMin: number; scaleMax: number } {
	const scores = levels.map((l) => l.score);
	return { scaleMin: Math.min(...scores), scaleMax: Math.max(...scores) };
}

/** True when `a` (untrusted, e.g. parsed JSON) has exactly the levels of `b`, in the same order. */
export function levelsEqual(a: unknown, b: readonly ScoreLevel[]): boolean {
	if (!Array.isArray(a) || a.length !== b.length) return false;
	return a.every((x: unknown, i) => {
		if (!x || typeof x !== 'object') return false;
		const l = x as Partial<ScoreLevel>;
		return (
			l.score === b[i].score &&
			l.label === b[i].label &&
			(l.descriptor ?? '') === (b[i].descriptor ?? '')
		);
	});
}

/**
 * Whether a criterion's levels/scale are exactly the given rubric defaults (used to decide
 * levelsMode 'inherit' for criteria that predate inheritance: the v7 migration and legacy imports).
 */
export function matchesDefaults(
	levels: unknown,
	scaleMin: number,
	scaleMax: number,
	defaults: readonly ScoreLevel[]
): boolean {
	const s = levelsScale(defaults);
	return scaleMin === s.scaleMin && scaleMax === s.scaleMax && levelsEqual(levels, defaults);
}

export const MIN_DEFAULT_LEVELS = 2;
export const MAX_DEFAULT_LEVELS = 11;

/**
 * Validate + normalize a rubric's default levels: 2..11 levels, unique integer scores, non-empty
 * labels (trimmed). Returned sorted ascending by score. Throws Error with a readable message.
 */
export function normalizeDefaultLevels(levels: readonly ScoreLevel[]): ScoreLevel[] {
	if (!Array.isArray(levels)) throw new Error('Default levels must be a list');
	if (levels.length < MIN_DEFAULT_LEVELS || levels.length > MAX_DEFAULT_LEVELS)
		throw new Error(
			`Default levels need between ${MIN_DEFAULT_LEVELS} and ${MAX_DEFAULT_LEVELS} levels`
		);
	const seen = new Set<number>();
	const out = (levels as readonly unknown[]).map((raw) => {
		const l = (raw && typeof raw === 'object' ? raw : {}) as Partial<ScoreLevel>;
		const score = Number(l.score);
		if (!Number.isInteger(score)) throw new Error('Level scores must be whole numbers');
		if (seen.has(score)) throw new Error(`Duplicate level score ${score}`);
		seen.add(score);
		const label = typeof l.label === 'string' ? l.label.trim() : '';
		if (!label) throw new Error(`Level ${score} needs a label`);
		return { score, label, descriptor: typeof l.descriptor === 'string' ? l.descriptor : '' };
	});
	return out.sort((a, b) => a.score - b.score);
}
