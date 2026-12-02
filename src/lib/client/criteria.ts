// Pure helpers for the criteria hierarchy (sections → leaf criteria).

import type { Criterion } from '#lib/types';

export function byOrder(a: Criterion, b: Criterion): number {
	return a.order - b.order || a.title.localeCompare(b.title);
}

export function childrenOf(criteria: Criterion[], parentId: string | null): Criterion[] {
	return criteria.filter((c) => (c.parentId ?? null) === parentId).sort(byOrder);
}

/** Depth-first order, each with its depth and section path. */
export function flatten(
	criteria: Criterion[]
): { criterion: Criterion; depth: number; path: string[] }[] {
	const ids = new Set(criteria.map((c) => c.id));
	const out: { criterion: Criterion; depth: number; path: string[] }[] = [];
	const walk = (parentId: string | null, depth: number, path: string[]) => {
		const kids = criteria
			.filter((c) =>
				parentId === null ? !c.parentId || !ids.has(c.parentId) : c.parentId === parentId
			)
			.sort(byOrder);
		for (const c of kids) {
			out.push({ criterion: c, depth, path });
			walk(c.id, depth + 1, [...path, c.title]);
		}
	};
	walk(null, 0, []);
	return out;
}

export function isLeaf(criteria: Criterion[], id: string): boolean {
	return !criteria.some((c) => c.parentId === id);
}

/** Leaf criteria in tree order (only leaves are graded). */
export function leaves(criteria: Criterion[]): { criterion: Criterion; path: string[] }[] {
	return flatten(criteria).filter((x) => isLeaf(criteria, x.criterion.id));
}

export function descendants(criteria: Criterion[], id: string): string[] {
	const out: string[] = [];
	const walk = (pid: string) => {
		for (const c of criteria) {
			if (c.parentId === pid) {
				out.push(c.id);
				walk(c.id);
			}
		}
	};
	walk(id);
	return out;
}

export function fmtScore(n: number | null | undefined, digits = 1): string {
	if (n === null || n === undefined || Number.isNaN(n)) return '—';
	return Number.isInteger(n) ? String(n) : n.toFixed(digits);
}

export function fmtBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
