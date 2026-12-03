import { describe, expect, it } from 'vitest';
import type { ReviewedFinding } from '#lib/types';
import {
	filterFindings,
	findingKey,
	findingsInPageOrder,
	pageGroups,
	successorAfterRemoval
} from './integrity';

let n = 0;
function finding(p: Partial<ReviewedFinding>): ReviewedFinding {
	n++;
	return {
		id: `f${n}`,
		documentId: 'd1',
		fileId: 'a',
		page: 1,
		kind: 'pdf-invisible-render',
		severity: 'warning',
		excerpt: `text ${n}`,
		detail: '',
		hidden: true,
		bbox: null,
		fingerprint: `fp${n}`,
		review: null,
		...p
	};
}

describe('findingsInPageOrder', () => {
	it('puts document-level findings first, then pages, then top to bottom and left to right', () => {
		const low = finding({ page: 2, bbox: { x: 72, y: 100, width: 50, height: 10 } });
		const high = finding({ page: 2, bbox: { x: 300, y: 700, width: 50, height: 10 } });
		const left = finding({ page: 2, bbox: { x: 10, y: 700, width: 50, height: 10 } });
		const noBox = finding({ page: 2, severity: 'high' });
		const p1 = finding({ page: 1, severity: 'info' });
		const doc = finding({ page: null, kind: 'pdf-metadata' });
		const order = findingsInPageOrder([low, noBox, high, p1, doc, left]);
		expect(order.map((f) => f.id)).toEqual([doc, p1, left, high, low, noBox].map((f) => f.id));
	});

	it('orders by severity when the place is the same', () => {
		const w = finding({ page: 3, severity: 'warning' });
		const h = finding({ page: 3, severity: 'high' });
		const i = finding({ page: 3, severity: 'info' });
		expect(findingsInPageOrder([i, w, h])).toEqual([h, w, i]);
	});
});

describe('pageGroups', () => {
	it('groups consecutive findings by page (null = document)', () => {
		const a = finding({ page: null });
		const b = finding({ page: 1 });
		const c = finding({ page: 1 });
		const d = finding({ page: 4 });
		expect(pageGroups([a, b, c, d])).toEqual([
			{ page: null, findings: [a] },
			{ page: 1, findings: [b, c] },
			{ page: 4, findings: [d] }
		]);
		expect(pageGroups([])).toEqual([]);
	});
});

describe('successorAfterRemoval', () => {
	it('moves to the finding that takes the place of the removed one', () => {
		const l = ['a', 'b', 'c', 'd'];
		expect(successorAfterRemoval(l, 'b')).toBe('c');
		expect(successorAfterRemoval(l, 'a')).toBe('b');
	});

	it('moves back to the new last one at the end, and to nothing when the list empties', () => {
		expect(successorAfterRemoval(['a', 'b', 'c'], 'c')).toBe('b');
		expect(successorAfterRemoval(['a'], 'a')).toBeNull();
		expect(successorAfterRemoval(['a', 'b'], 'x')).toBeNull();
	});

	it('gives a fast triage loop over the Open list', () => {
		const fs = [finding({}), finding({}), finding({})];
		let open = filterFindings(fs, 'open');
		let cur: ReviewedFinding | null = open[0];
		const visited: string[] = [];
		while (cur) {
			visited.push(cur.id);
			const next: ReviewedFinding | null = successorAfterRemoval(open, cur);
			const done = cur;
			// Dismiss it: it leaves the Open list.
			open = filterFindings(
				open.map((f): ReviewedFinding =>
					f === done ? { ...f, review: { status: 'dismissed', note: '', reviewedAt: '' } } : f
				),
				'open'
			);
			cur = next ? (open.find((f) => f.id === next.id) ?? null) : null;
		}
		expect(visited).toEqual(fs.map((f) => f.id));
		expect(open).toEqual([]);
	});
});

describe('findingKey', () => {
	it('prefers the fingerprint, which survives rescans', () => {
		expect(findingKey({ id: 'x', fingerprint: 'abc' })).toBe('abc');
		expect(findingKey({ id: 'x', fingerprint: undefined })).toBe('x');
	});
});
