// "Candidate text" of a page: everything a judge could be given (visible text with the hidden
// segments put back where they were, side content at the end), with each part tagged. It is the
// coordinate system shared by judgeText's flagged spans, chunkForScreening and locateSpan.
import type { FindingKind } from './types.ts';
import type { ScannedPage } from './types.ts';

export interface CandidatePart {
	/** [start, end) in the candidate text. */
	start: number;
	end: number;
	/** visible: page text a human sees; hidden: a hidden segment; sep: a separator EvalBot inserted. */
	type: 'visible' | 'hidden' | 'sep';
	/** visible parts: where the part starts in the page's visibleText. */
	visibleStart?: number;
	/** hidden parts: index into page.hiddenSegments, and its kind. */
	segment?: number;
	kind?: FindingKind;
}

export interface CandidateText {
	page: number;
	/** Identical to judgeText(…, 'include') before sanitizing. */
	text: string;
	parts: CandidatePart[];
}

/**
 * Build the candidate text of a page: inline hidden segments inserted at their offsets (a space is
 * added on either side when they would otherwise touch a visible word), then side segments (inline
 * false) each on their own line at the end.
 */
export function candidateText(page: ScannedPage): CandidateText {
	const parts: CandidatePart[] = [];
	let text = '';
	const push = (type: CandidatePart['type'], s: string, extra: Partial<CandidatePart> = {}) => {
		if (!s && type !== 'hidden') return;
		parts.push({ start: text.length, end: text.length + s.length, type, ...extra });
		text += s;
	};
	const vis = page.visibleText;
	const order = page.hiddenSegments
		.map((s, i) => ({ s, i }))
		.filter(({ s }) => s.inline)
		.sort((a, b) => a.s.offset - b.s.offset);
	let pos = 0;
	for (const { s, i } of order) {
		const at = Math.min(Math.max(s.offset, pos), vis.length);
		push('visible', vis.slice(pos, at), { visibleStart: pos });
		if (text && !/\s$/.test(text)) push('sep', ' ');
		push('hidden', s.text, { segment: i, kind: s.kind });
		if (at < vis.length && !/^\s/.test(vis.slice(at))) push('sep', ' ');
		pos = at;
	}
	push('visible', vis.slice(pos), { visibleStart: pos });
	const side = page.hiddenSegments.map((s, i) => ({ s, i })).filter(({ s }) => !s.inline);
	side.forEach(({ s, i }, k) => {
		if (k === 0 ? text && !text.endsWith('\n') : true) push('sep', '\n');
		push('hidden', s.text, { segment: i, kind: s.kind });
	});
	return { page: page.page, text, parts };
}

/** Whether [start, end) of the candidate text overlaps a hidden part. */
export function overlapsHidden(c: CandidateText, start: number, end: number): boolean {
	return c.parts.some((p) => p.type === 'hidden' && p.start < end && p.end > start);
}
