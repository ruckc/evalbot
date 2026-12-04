import { describe, expect, it } from 'vitest';
import type { ReviewedFinding } from '#lib/types';
import { filterFindings, findingKey, findingsInPageOrder } from './integrity';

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

describe('filterFindings', () => {
	it('keeps the findings in a review state, or all of them', () => {
		const open = finding({});
		const dismissed = finding({ review: { status: 'dismissed', note: '', reviewedAt: '' } });
		expect(filterFindings([open, dismissed], 'open')).toEqual([open]);
		expect(filterFindings([open, dismissed], 'dismissed')).toEqual([dismissed]);
		expect(filterFindings([open, dismissed], 'all')).toEqual([open, dismissed]);
	});
});

describe('findingKey', () => {
	it('prefers the fingerprint, which survives rescans', () => {
		expect(findingKey({ id: 'x', fingerprint: 'abc' })).toBe('abc');
		expect(findingKey({ id: 'x', fingerprint: undefined })).toBe('x');
	});
});
