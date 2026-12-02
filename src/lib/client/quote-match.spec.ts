import { describe, expect, it } from 'vitest';
import { findQuote, rangesBySegment, splitHighlighted } from './quote-match';

describe('findQuote', () => {
	it('matches across segments, ignoring whitespace, case and punctuation', () => {
		const segs = ['The team will deliver ', 'the System within', ' six months.'];
		const m = findQuote(segs, 'will deliver the system  within six MONTHS');
		expect(m?.exact).toBe(true);
		expect(m?.ranges).toEqual([
			{ segment: 0, start: 9, end: 21 },
			{ segment: 1, start: 0, end: 17 },
			{ segment: 2, start: 1, end: 11 }
		]);
	});

	it('joins words hyphenated at a line break and folds curly quotes and accents', () => {
		const m = findQuote(['an imple-', 'mentation “café” plan'], 'implementation "cafe" plan');
		expect(m?.exact).toBe(true);
		expect(m?.ranges.map((r) => r.segment)).toEqual([0, 1]);
	});

	it('falls back to the longest run of consecutive quote words', () => {
		const text = 'Our approach uses weekly status reports and monthly reviews with the client.';
		const m = findQuote([text], 'The vendor uses weekly status reports and monthly reviews always');
		expect(m?.exact).toBe(false);
		const r = m!.ranges[0];
		expect(text.slice(r.start, r.end)).toBe('uses weekly status reports and monthly reviews');
	});

	it('matches elided quotes fragment by fragment', () => {
		const text = 'First part of the sentence here. Then much later the second part appears.';
		const m = findQuote([text], 'First part of the sentence … the second part appears');
		expect(m?.exact).toBe(true);
		expect(m?.ranges).toHaveLength(2);
	});

	it('returns null when nothing matches', () => {
		expect(findQuote(['completely unrelated text'], 'quality assurance plan')).toBeNull();
		expect(findQuote([''], 'anything')).toBeNull();
	});
});

describe('splitHighlighted', () => {
	it('splits text into plain and highlighted parts', () => {
		const m = findQuote(['Hello big world'], 'big world');
		const ranges = rangesBySegment(m!).get(0)!;
		expect(splitHighlighted('Hello big world', ranges)).toEqual([
			{ text: 'Hello ', hl: false },
			{ text: 'big world', hl: true }
		]);
	});
});
