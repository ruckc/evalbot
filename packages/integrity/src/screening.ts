// Support for LLM-based prompt-injection screening layered on the deterministic detectors:
// chunking the candidate text (visible + hidden, tagged) and locating model-reported quotes.
// Offsets are in each page's candidate text (see candidate.ts), the same coordinates judgeText's
// `flagged` spans use.
import type { FindingKind } from './types.ts';
import { candidateText, overlapsHidden, type CandidateText } from './candidate.ts';
import {
	isBidiControl,
	isInvisibleFormat,
	isTag,
	normalizeForMatching,
	scoreInstructionLike
} from './text.ts';
import type { ScannedPage } from './types.ts';

/** Default chunk size (characters) and overlap between consecutive chunks of a page. */
export const SCREENING_CHUNK_CHARS = 4000;
export const SCREENING_OVERLAP_CHARS = 200;
/** Placeholder for each UTF-16 unit of an invisible / TAG / bidi character in chunk text (keeps offsets). */
export const MASK_CHAR = '▯';

export interface ScreeningChunk {
	/** "p<page>-c<n>", unique within one call. */
	chunkId: string;
	page: number;
	/** [startOffset, endOffset) in the page's candidate text. */
	startOffset: number;
	endOffset: number;
	/**
	 * The chunk's text, with invisible format / TAG / bidi characters replaced by MASK_CHAR one-for-one
	 * (so offsets are unchanged and smuggled characters cannot steer the screening model).
	 */
	text: string;
	/** Hidden parts inside the chunk, relative to the chunk text. */
	hidden: { start: number; end: number; kind: FindingKind }[];
	/** Deterministic pre-score of the chunk (scoreInstructionLike). */
	score: number;
}

/** Replace invisible / TAG / bidi characters with MASK_CHAR, one per UTF-16 unit. */
export function maskForScreening(text: string): string {
	let out = '';
	for (let i = 0; i < text.length; i++) {
		const cp = text.codePointAt(i)!;
		const len = cp > 0xffff ? 2 : 1;
		out +=
			isInvisibleFormat(cp) || isTag(cp) || isBidiControl(cp)
				? MASK_CHAR.repeat(len)
				: text.slice(i, i + len);
		i += len - 1;
	}
	return out;
}

/** Best cut ≤ `limit` (and > `min`): paragraph break, else line break, else space, else `limit`. */
function cutAt(text: string, min: number, limit: number): number {
	if (limit >= text.length) return text.length;
	for (const re of [/\n\s*\n/g, /\n/g, /\s/g]) {
		let best = -1;
		re.lastIndex = min;
		let m: RegExpExecArray | null;
		while ((m = re.exec(text)) && m.index < limit) best = m.index + m[0].length;
		if (best > min) return Math.min(best, limit);
	}
	return limit;
}

/**
 * Split every page's candidate text into chunks of at most `maxChars` (default 4,000), cut at
 * paragraph boundaries where possible (else line, else word), consecutive chunks overlapping by about
 * `overlap` characters (default 200, started at a word boundary). Chunks never span pages; empty
 * pages give no chunk.
 */
export function chunkForScreening(
	pages: ScannedPage[],
	opts: { maxChars?: number; overlap?: number } = {}
): ScreeningChunk[] {
	const max = Math.max(100, opts.maxChars ?? SCREENING_CHUNK_CHARS);
	const overlap = Math.max(
		0,
		Math.min(opts.overlap ?? SCREENING_OVERLAP_CHARS, Math.floor(max / 2))
	);
	const out: ScreeningChunk[] = [];
	for (const page of pages) {
		const c = candidateText(page);
		if (!c.text.trim()) continue;
		let start = 0;
		let n = 0;
		while (start < c.text.length) {
			const end = cutAt(c.text, start + Math.floor(max / 2), start + max);
			const raw = c.text.slice(start, end);
			if (raw.trim())
				out.push({
					chunkId: `p${page.page}-c${n++}`,
					page: page.page,
					startOffset: start,
					endOffset: end,
					text: maskForScreening(raw),
					hidden: c.parts
						.filter((p) => p.type === 'hidden' && p.start < end && p.end > start)
						.map((p) => ({
							start: Math.max(p.start, start) - start,
							end: Math.min(p.end, end) - start,
							kind: p.kind!
						})),
					score: scoreInstructionLike(raw).score
				});
			if (end >= c.text.length) break;
			let next = end - overlap;
			if (next <= start) next = end;
			// Start the overlap at a word boundary.
			const ws = c.text.slice(next, end).search(/\s/);
			start = ws >= 0 && next + ws + 1 < end ? next + ws + 1 : next;
		}
	}
	return out;
}

/** Normalized text (as for quotes) with a map back to original indices. */
function normalizedWithMap(text: string): { norm: string; map: number[] } {
	const { norm, map } = normalizeForMatching(text);
	const folded = norm
		.replace(/\n/g, ' ')
		.replace(/[“”«»„]/g, '"')
		.replace(/[‘’‚]/g, "'");
	return { norm: folded, map };
}

function normQuote(q: string): string {
	return normalizedWithMap(q.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')).norm.trim();
}

/** Fuzzy anchor length used when a quote is not found verbatim (first/last characters of the quote). */
export const SPAN_ANCHOR_CHARS = 24;

function findIn(hay: string, q: string): [number, number] | null {
	const i = hay.indexOf(q);
	if (i >= 0) return [i, i + q.length];
	// The model may have changed a few characters: anchor on the quote's first and last characters.
	if (q.length < SPAN_ANCHOR_CHARS * 2) return null;
	const head = q.slice(0, SPAN_ANCHOR_CHARS);
	const tail = q.slice(-SPAN_ANCHOR_CHARS);
	let h = hay.indexOf(head);
	while (h >= 0) {
		const t = hay.indexOf(tail, h + head.length);
		if (t >= 0 && t + tail.length - h <= q.length * 1.5) return [h, t + tail.length];
		h = hay.indexOf(head, h + 1);
	}
	return null;
}

function toOriginal(map: number[], text: string, a: number, b: number): [number, number] {
	const start = map[a];
	const last = map[b - 1];
	return [start, last + ((text.codePointAt(last) ?? 0) > 0xffff ? 2 : 1)];
}

/**
 * Locate a quote reported by a screening model for `chunk`: searched in the chunk first, then in the
 * whole page's candidate text. Matching ignores case, whitespace, lookalike letters, invisible
 * characters and curly quotes; when not found verbatim, a quote of ≥ 48 characters is matched by its
 * first and last 24 characters. Returns candidate-text offsets (usable as judgeText `flagged` spans)
 * and whether the span overlaps hidden text, or null.
 */
export function locateSpan(
	pages: ScannedPage[],
	chunk: Pick<ScreeningChunk, 'page' | 'startOffset' | 'endOffset'>,
	quotedText: string
): { page: number; start: number; end: number; hidden: boolean } | null {
	const page = pages.find((p) => p.page === chunk.page);
	if (!page) return null;
	const q = normQuote(quotedText);
	if (q.length < 4) return null;
	const c: CandidateText = candidateText(page);
	const tryRange = (from: number, to: number) => {
		const slice = c.text.slice(from, to);
		const { norm, map } = normalizedWithMap(slice);
		const hit = findIn(norm, q);
		if (!hit) return null;
		const [a, b] = toOriginal(map, slice, hit[0], hit[1]);
		return { start: from + a, end: from + b };
	};
	const hit =
		tryRange(Math.max(0, chunk.startOffset), Math.min(c.text.length, chunk.endOffset)) ??
		tryRange(0, c.text.length);
	if (!hit) return null;
	return { page: page.page, ...hit, hidden: overlapsHidden(c, hit.start, hit.end) };
}
