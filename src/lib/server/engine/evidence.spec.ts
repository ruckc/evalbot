import { describe, expect, it } from 'vitest';
import { normalizeText, quoteMatches, tokenOverlap, tokenize, verifyEvidence } from './evidence';

const F = { fileId: 'f1', fileName: 'p.pdf' };
const pages = [
	{
		...F,
		page: 1,
		text: 'Executive Summary\nThe applicant proposes a  phased   approach to the program.'
	},
	{
		...F,
		page: 2,
		text: 'Our Program Director has 15 years of experience managing\ncommunity health pro-\ngrams.'
	},
	{ ...F, page: 3, text: 'Risk register: “schedule slip” — mitigated by weekly reviews.' }
];

describe('normalizeText', () => {
	it('collapses whitespace, lowercases, unifies quotes and dashes, de-hyphenates', () => {
		expect(normalizeText('A  “B”\n—  C')).toBe('a "b" - c');
		expect(normalizeText('pro-\ngrams')).toBe('programs');
	});
});

describe('quoteMatches', () => {
	it('matches exact substrings ignoring case/whitespace', () => {
		expect(quoteMatches('the applicant proposes a phased approach', pages[0].text)).toBe(true);
	});
	it('matches across line-break hyphenation and smart quotes', () => {
		expect(quoteMatches('managing community health programs', pages[1].text)).toBe(true);
		expect(quoteMatches('"schedule slip" - mitigated by weekly reviews', pages[2].text)).toBe(true);
	});
	it('accepts ellipsis-separated fragments', () => {
		expect(quoteMatches('Program Director ... 15 years of experience', pages[1].text)).toBe(true);
	});
	it('accepts close paraphrase-free variants via token overlap ≥ 0.8', () => {
		// one word differs out of 10 → 0.9
		expect(
			quoteMatches('Our Program Director has 15 years of experience managing', pages[1].text)
		).toBe(true);
		expect(
			quoteMatches('Our Program Director has 15 years of deep experience', pages[1].text)
		).toBe(true);
	});
	it('rejects fabricated quotes', () => {
		expect(quoteMatches('We guarantee delivery within 30 days of award', pages[1].text)).toBe(
			false
		);
		expect(quoteMatches('', pages[1].text)).toBe(false);
	});
});

describe('tokenOverlap', () => {
	it('computes best window multiset overlap', () => {
		expect(tokenOverlap(tokenize('a b c d'), tokenize('x a b c d y'))).toBe(1);
		expect(tokenOverlap(tokenize('a b c z'), tokenize('x a b c d y'))).toBe(0.75);
		expect(tokenOverlap(tokenize('a a'), tokenize('a b a'))).toBe(0.5);
	});
});

describe('verifyEvidence', () => {
	it('verifies on the cited page', () => {
		expect(verifyEvidence({ page: 1, quote: 'phased approach' }, pages)).toEqual({
			file: 'p.pdf',
			page: 1,
			quote: 'phased approach',
			verified: true
		});
	});
	it('corrects a wrong page number when the quote exists elsewhere', () => {
		expect(verifyEvidence({ page: 1, quote: 'weekly reviews' }, pages)).toMatchObject({
			page: 3,
			verified: true
		});
		expect(verifyEvidence({ page: null, quote: 'Program Director' }, pages)).toMatchObject({
			page: 2,
			verified: true
		});
	});
	it('marks unfound quotes unverified and keeps the cited page', () => {
		expect(
			verifyEvidence({ page: 2, quote: 'ISO 9001 certified quality system' }, pages)
		).toMatchObject({
			page: 2,
			verified: false
		});
	});
});

describe('verifyEvidence across files', () => {
	const multi = [
		{ fileId: 'a', fileName: 'Technical.pdf', page: 1, text: 'Approach overview and phased plan.' },
		{ fileId: 'a', fileName: 'Technical.pdf', page: 2, text: 'Staffing: the lead has 15 years.' },
		{ fileId: 'b', fileName: 'Cost.pdf', page: 1, text: 'Total cost is fixed at 40 dollars.' },
		{ fileId: 'b', fileName: 'Cost.pdf', page: 2, text: 'Staffing: the lead has 15 years.' }
	];
	it('prefers the cited file + page, then the cited file', () => {
		expect(
			verifyEvidence({ file: 'Cost.pdf', page: 2, quote: 'the lead has 15 years' }, multi)
		).toEqual({ file: 'Cost.pdf', page: 2, quote: 'the lead has 15 years', verified: true });
		// right file, wrong page → corrected within the file (not to Technical.pdf p2)
		expect(
			verifyEvidence({ file: 'Cost.pdf', page: 1, quote: 'the lead has 15 years' }, multi)
		).toMatchObject({ file: 'Cost.pdf', page: 2, verified: true });
	});
	it('corrects the file when the quote is only in another file', () => {
		expect(
			verifyEvidence({ file: 'Technical.pdf', page: 1, quote: 'fixed at 40 dollars' }, multi)
		).toMatchObject({ file: 'Cost.pdf', page: 1, verified: true });
		expect(verifyEvidence({ file: null, page: null, quote: 'phased plan' }, multi)).toMatchObject({
			file: 'Technical.pdf',
			page: 1,
			verified: true
		});
	});
	it('normalizes cited names (case, path) and nulls unknown files', () => {
		expect(
			verifyEvidence(
				{ file: 'docs/cost.PDF', page: 9, quote: 'not in the text at all here' },
				multi
			)
		).toEqual({ file: 'Cost.pdf', page: 9, quote: 'not in the text at all here', verified: false });
		expect(
			verifyEvidence({ file: 'Other.pdf', page: 1, quote: 'not in the text at all here' }, multi)
		).toMatchObject({ file: null, verified: false });
	});
	it('fills the only file name for single-file submissions', () => {
		expect(
			verifyEvidence({ file: 'whatever', page: 1, quote: 'phased approach' }, pages)
		).toMatchObject({ file: 'p.pdf', verified: true });
	});
});
