import { describe, expect, it } from 'vitest';
import {
	cellCounts,
	effectiveLeafWeights,
	judgeCellState,
	judgeTotal,
	layoutDots,
	shortJudgeLabels,
	stripAriaLabel,
	type JudgeCell
} from './cells';
import { effectiveLeafWeights as serverWeights } from '#lib/server/scoring';
import type { Criterion, Grade } from '#lib/types';

const grade = (p: Partial<Grade>): Grade =>
	({
		id: 'g',
		judgeId: 'j',
		criterionHash: 'h',
		judgeHash: 'jh',
		documentHash: '',
		status: 'done',
		score: 3,
		normalized: 0.75,
		error: null,
		...p
	}) as Grade;

describe('judgeCellState', () => {
	const crit = { hash: 'h' };
	const judge = { configHash: 'jh' } as never;
	it('treats Cancelled as cancelled, not an error', () => {
		expect(
			judgeCellState(grade({ status: 'error', error: 'Cancelled' }), crit, judge, null)
		).toEqual({ state: 'cancelled', note: null });
		expect(judgeCellState(grade({ status: 'error', error: 'boom' }), crit, judge, null).state).toBe(
			'error'
		);
	});
	it('flags outdated grades by criterion and judge hash', () => {
		expect(judgeCellState(grade({ criterionHash: 'x' }), crit, judge, null).state).toBe('outdated');
		expect(judgeCellState(grade({ judgeHash: 'x' }), crit, judge, null).state).toBe('outdated');
		expect(judgeCellState(grade({}), crit, judge, null).state).toBe('done');
		expect(judgeCellState(grade({ status: 'running' }), crit, judge, null).state).toBe('pending');
		expect(judgeCellState(undefined, crit, judge, null).state).toBe('missing');
	});
});

describe('counts and aria label', () => {
	it('summarizes the judges of a cell', () => {
		const rows = [
			{ state: 'done', grade: grade({ score: 4 }) },
			{ state: 'outdated', grade: grade({ score: 2 }) },
			{ state: 'pending' },
			{ state: 'cancelled' },
			{ state: 'error' }
		] as JudgeCell[];
		expect(cellCounts(rows)).toMatchObject({
			scored: 2,
			pending: 1,
			cancelled: 1,
			error: 1,
			outdated: 1
		});
		expect(stripAriaLabel(rows, 3)).toBe(
			'5 judges: scores 2, 4; mean 3; 1 pending, 1 failed, 1 cancelled, 1 outdated'
		);
	});
});

describe('layoutDots', () => {
	it('keeps identical scores distinguishable in at most two rows', () => {
		const out = layoutDots(
			Array.from({ length: 8 }, (_, i) => ({ key: String(i), pos: 0.5 })),
			88
		);
		expect(new Set(out.map((d) => d.row))).toEqual(new Set([-1, 1]));
		for (const row of [-1, 1]) {
			const xs = out
				.filter((d) => d.row === row)
				.map((d) => d.x)
				.sort((a, b) => a - b);
			for (let i = 1; i < xs.length; i++) expect(xs[i] - xs[i - 1]).toBeGreaterThanOrEqual(7);
		}
	});
	it('leaves lone dots on the centre line and clamps to the track', () => {
		const out = layoutDots(
			[
				{ key: 'a', pos: 0 },
				{ key: 'b', pos: 1 }
			],
			80
		);
		expect(out).toEqual([
			{ key: 'a', x: 4, row: 0 },
			{ key: 'b', x: 76, row: 0 }
		]);
	});
});

describe('weights and totals', () => {
	const crit = (id: string, weight: number, parentId: string | null = null) =>
		({ id, weight, parentId }) as Criterion;
	const criteria = [
		crit('s1', 2),
		crit('s2', 1),
		crit('a', 1, 's1'),
		crit('b', 3, 's1'),
		crit('c', -1, 's2')
	];
	it('matches the server', () => {
		expect([...effectiveLeafWeights(criteria)]).toEqual([...serverWeights(criteria)]);
	});
	it('computes a judge total from its own grades', () => {
		const w = effectiveLeafWeights(criteria);
		const t = judgeTotal(
			[grade({ normalized: 1 }), grade({ normalized: 0 }), undefined],
			['a', 'b', 'c'],
			w
		);
		expect(t.complete).toBe(false);
		expect(t.total).toBeCloseTo(25);
	});
});

describe('shortJudgeLabels', () => {
	it('makes unique short labels', () => {
		const m = shortJudgeLabels([
			{ id: '1', label: 'Granite strict' },
			{ id: '2', label: 'Granite skeptic' },
			{ id: '3', label: 'Claude' }
		]);
		expect([...m.values()]).toEqual(['GS', 'GS2', 'CLA']);
	});
});
