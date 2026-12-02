// Finds a cited quote in page text so a viewer can highlight it.
//
// Text is compared on letters and digits only (lower-cased, accents and ligatures folded), so
// differences in whitespace, line breaks, hyphenation at line ends, punctuation and curly quotes don't
// matter. A quote may be split over several text segments (a PDF text layer has one per text run).
// When the whole quote isn't found, the longest run of consecutive quote words that is found is used
// instead (a "partial" match). Quotes elided with "..." / "…" are matched fragment by fragment.

/** A character range [start, end) within one segment (UTF-16 offsets). */
export interface SegmentRange {
	segment: number;
	start: number;
	end: number;
}

export interface QuoteMatch {
	ranges: SegmentRange[];
	/** True when every fragment of the quote was found word for word. */
	exact: boolean;
}

interface TextIndex {
	/** Normalized text: lower-case letters and digits only. */
	norm: string;
	/** For each normalized char: segment index, and the source char's [start, end) offsets. */
	seg: Int32Array;
	from: Int32Array;
	to: Int32Array;
}

const KEEP = /[\p{L}\p{N}]/u;
const MARKS = /\p{M}/gu;

/** Folds one source character into zero or more normalized characters. */
function fold(ch: string): string {
	const f = ch.normalize('NFKD').replace(MARKS, '').toLowerCase();
	let out = '';
	for (const c of f) if (KEEP.test(c)) out += c;
	return out;
}

/** Builds the normalized text of several segments, keeping a map back to the source characters. */
export function indexText(segments: readonly string[]): TextIndex {
	let norm = '';
	const seg: number[] = [];
	const from: number[] = [];
	const to: number[] = [];
	segments.forEach((s, i) => {
		let off = 0;
		for (const ch of s) {
			const f = fold(ch);
			for (const c of f) {
				norm += c;
				seg.push(i);
				from.push(off);
				to.push(off + ch.length);
			}
			off += ch.length;
		}
	});
	return {
		norm,
		seg: Int32Array.from(seg),
		from: Int32Array.from(from),
		to: Int32Array.from(to)
	};
}

/** The quote's words, normalized like the page text. */
export function quoteTokens(quote: string): string[] {
	return quote
		.normalize('NFKD')
		.replace(MARKS, '')
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter(Boolean);
}

/** Splits a quote at elisions ("...", "…", "[...]"). */
function fragments(quote: string): string[] {
	return quote
		.split(/\s*\[?(?:\.{3,}|…)\]?\s*/u)
		.map((s) => s.trim())
		.filter((s) => quoteTokens(s).length > 0);
}

const MIN_PARTIAL_TOKENS = 3;
const MIN_PARTIAL_CHARS = 12;

/** Finds one fragment: [start, end) in the normalized text, or null. */
function findFragment(
	norm: string,
	tokens: string[],
	from = 0
): { start: number; end: number; exact: boolean } | null {
	const whole = tokens.join('');
	if (!whole) return null;
	const at = norm.indexOf(whole, from);
	if (at >= 0) return { start: at, end: at + whole.length, exact: true };
	// Longest run of consecutive tokens that is present (and long enough not to be a coincidence).
	for (let len = tokens.length - 1; len >= MIN_PARTIAL_TOKENS; len--) {
		for (let i = 0; i + len <= tokens.length; i++) {
			const run = tokens.slice(i, i + len).join('');
			if (run.length < MIN_PARTIAL_CHARS) continue;
			const p = norm.indexOf(run, from);
			if (p >= 0) return { start: p, end: p + run.length, exact: false };
		}
	}
	return null;
}

/** Converts a normalized range back to per-segment source ranges. */
function toRanges(ix: TextIndex, start: number, end: number): SegmentRange[] {
	const out: SegmentRange[] = [];
	for (let i = start; i < end; i++) {
		const s = ix.seg[i];
		const last = out.at(-1);
		if (last && last.segment === s) {
			last.end = Math.max(last.end, ix.to[i]);
		} else {
			out.push({ segment: s, start: ix.from[i], end: ix.to[i] });
		}
	}
	return out;
}

/** Finds a quote in an index; null when no fragment of it is found. */
export function matchIndex(ix: TextIndex, quote: string): QuoteMatch | null {
	const frags = fragments(quote);
	if (!frags.length || !ix.norm) return null;
	const ranges: SegmentRange[] = [];
	let exact = true;
	let found = 0;
	let from = 0;
	for (const f of frags) {
		const hit =
			findFragment(ix.norm, quoteTokens(f), from) ?? findFragment(ix.norm, quoteTokens(f));
		if (!hit) {
			exact = false;
			continue;
		}
		found++;
		if (!hit.exact) exact = false;
		ranges.push(...toRanges(ix, hit.start, hit.end));
		from = hit.end;
	}
	return found ? { ranges, exact } : null;
}

/** Finds a quote in a list of text segments (one string for plain text). */
export function findQuote(segments: readonly string[], quote: string): QuoteMatch | null {
	return matchIndex(indexText(segments), quote);
}

/** Merges ranges per segment (sorted, overlapping ranges joined). */
export function rangesBySegment(m: QuoteMatch): Map<number, [number, number][]> {
	const by = new Map<number, [number, number][]>();
	for (const r of m.ranges) {
		const list = by.get(r.segment) ?? [];
		list.push([r.start, r.end]);
		by.set(r.segment, list);
	}
	for (const [k, list] of by) {
		list.sort((a, b) => a[0] - b[0]);
		const merged: [number, number][] = [];
		for (const r of list) {
			const last = merged.at(-1);
			if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
			else merged.push([r[0], r[1]]);
		}
		by.set(k, merged);
	}
	return by;
}

/** Splits text into plain and highlighted parts for the given ranges. */
export function splitHighlighted(
	text: string,
	ranges: [number, number][]
): { text: string; hl: boolean }[] {
	const parts: { text: string; hl: boolean }[] = [];
	let pos = 0;
	for (const [a, b] of ranges) {
		if (a > pos) parts.push({ text: text.slice(pos, a), hl: false });
		if (b > a) parts.push({ text: text.slice(a, b), hl: true });
		pos = Math.max(pos, b);
	}
	if (pos < text.length) parts.push({ text: text.slice(pos), hl: false });
	return parts;
}
