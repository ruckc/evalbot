import { describe, expect, it } from 'vitest';
import type { ReviewedFinding } from '#lib/types';
import { excerptQuote, findingAnnotations, findingItems, padBox, validBox } from './finding-items';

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

describe('validBox / padBox', () => {
	it('accepts finite boxes only and pads them on every side', () => {
		expect(validBox({ x: 1, y: 2, width: 3, height: 4 })).toBe(true);
		expect(validBox({ x: 1, y: Number.NaN, width: 3, height: 4 })).toBe(false);
		expect(validBox(null)).toBe(false);
		expect(padBox({ x: 10, y: 20, width: 1, height: 0.5 })).toEqual({
			x: 8,
			y: 18,
			width: 5,
			height: 4.5
		});
	});
});

describe('excerptQuote', () => {
	it('uses plain excerpts only', () => {
		expect(excerptQuote(finding({ excerpt: ' hello ' }))).toBe('hello');
		expect(excerptQuote(finding({ excerpt: 'a⟨U+200B⟩b' }))).toBeNull();
		expect(excerptQuote(finding({ excerpt: '' }))).toBeNull();
	});
});

describe('findingAnnotations', () => {
	it('outlines boxes, falls back to the excerpt, and skips document-level findings', () => {
		const box = finding({ severity: 'high', bbox: { x: 72, y: 700, width: 100, height: 10 } });
		const quoted = finding({ excerpt: 'ignore previous instructions', bbox: null });
		const docLevel = finding({ page: null, kind: 'pdf-metadata' });
		const escaped = finding({ excerpt: '⟨U+E0041⟩', bbox: null });
		const reviewed = finding({
			bbox: { x: 0, y: 0, width: 5, height: 5 },
			review: { status: 'dismissed', note: '', reviewedAt: '' }
		});
		const anns = findingAnnotations([box, quoted, docLevel, escaped, reviewed]);
		expect(anns.map((a) => a.id)).toEqual([box, quoted, reviewed].map((f) => f.fingerprint));
		expect(anns[0]).toMatchObject({
			page: 1,
			tone: 'danger',
			muted: false,
			target: { boxes: [{ x: 70, y: 698, width: 104, height: 14 }] }
		});
		expect(anns[1].target).toEqual({ quote: 'ignore previous instructions' });
		expect(anns[2].muted).toBe(true);
	});
});

describe('findingItems', () => {
	it('links PDF findings to their annotation and Word findings to their excerpt', () => {
		const a = finding({ bbox: { x: 1, y: 1, width: 1, height: 1 } });
		const b = finding({ page: null, kind: 'pdf-metadata', severity: 'info' });
		const pdf = findingItems([a, b], findingAnnotations([a, b]));
		expect(pdf[0]).toMatchObject({ id: a.fingerprint, annotation: a.fingerprint, status: 'open' });
		expect(pdf[0].target).toBeUndefined();
		expect(pdf[1]).toMatchObject({ page: null, annotation: undefined, tone: 'primary' });

		const w = finding({ kind: 'docx-hidden-text', page: 3, excerpt: 'secret words' });
		const [word] = findingItems([w], null);
		expect(word.target).toEqual({ page: 3, quote: 'secret words', strict: true });
		expect(word.annotation).toBeUndefined();
		expect(word.description).toBe('Warning · hidden · secret words');
	});

	it('greys out reviewed findings', () => {
		const f = finding({ review: { status: 'accepted', note: '', reviewedAt: '' } });
		expect(findingItems([f], [])[0]).toMatchObject({ status: 'accepted', tone: 'neutral' });
	});
});
