// Integrity findings as @ruckc/truss-pdf review items (the review panel's list) and annotations (the
// overlays on the page).
//
// The scanner (`@evalbot/integrity` pdf.ts) reports a finding's bbox in PDF default user space, the
// space of the page's /CropBox (which may have a non-zero origin), before /Rotate: exactly what a
// truss-pdf `PdfBox` is, so boxes are passed as they are (truss-pdf maps them through the pdf.js
// viewport, crop box origin and rotation included).

import type { PdfAnnotation, PdfAnnotationTone, ReviewItem, ReviewTone } from '@ruckc/truss-pdf';
import { SEVERITY, findingKey, findingLabel, reviewState } from '#lib/client/integrity';
import type { FindingSeverity, ReviewedFinding } from '#lib/types';

/** A finding in the review panel; `finding` is the finding itself. */
export type FindingItem = ReviewItem & { finding: ReviewedFinding };

type Box = { x: number; y: number; width: number; height: number };

/** Whether every coordinate of a box is a finite number. */
export const validBox = (b: Box | null | undefined): b is Box =>
	!!b && [b.x, b.y, b.width, b.height].every(Number.isFinite);

/** Points added around a box, so microscopic (0.5 pt) text still gets a visible outline. */
const PAD = 2;
export const padBox = (b: Box, pad = PAD): Box => ({
	x: b.x - pad,
	y: b.y - pad,
	width: b.width + 2 * pad,
	height: b.height + 2 * pad
});

const ANNOTATION_TONE: Record<FindingSeverity, PdfAnnotationTone> = {
	high: 'danger',
	warning: 'warning',
	info: 'info'
};
const ITEM_TONE: Record<FindingSeverity, ReviewTone> = {
	high: 'danger',
	warning: 'warning',
	info: 'primary'
};

/** The excerpt as a quote to find in the page text, or null when it isn't plain text (escapes like ⟨U+200B⟩). */
export function excerptQuote(f: ReviewedFinding): string | null {
	const q = f.excerpt?.trim();
	return q && !q.includes('⟨') ? q.slice(0, 300) : null;
}

/** "Invisible text (PDF) (high)": an overlay's label. */
export const boxLabel = (f: ReviewedFinding) =>
	`${findingLabel(f.kind)} (${SEVERITY[f.severity].label.toLowerCase()})`;

/**
 * Overlays for a PDF's findings with a page: their bbox (padded) when they have one, else their excerpt
 * found in the page text. Severity sets the tone; reviewed findings are muted.
 */
export function findingAnnotations(findings: ReviewedFinding[]): PdfAnnotation[] {
	const out: PdfAnnotation[] = [];
	for (const f of findings) {
		if (f.page === null) continue;
		const quote = validBox(f.bbox) ? null : excerptQuote(f);
		if (!validBox(f.bbox) && !quote) continue;
		out.push({
			id: findingKey(f),
			page: f.page,
			target: validBox(f.bbox) ? { boxes: [padBox(f.bbox)] } : { quote: quote! },
			tone: ANNOTATION_TONE[f.severity],
			label: boxLabel(f),
			muted: reviewState(f) !== 'open'
		});
	}
	return out;
}

/** First line of an excerpt, for the list rows. */
const firstLine = (s: string) => s.split('\n', 1)[0].slice(0, 160);

/**
 * Review items for findings in navigation order. PDF findings point at their annotation (when they have
 * one); Word findings (text only) go to their excerpt on their page.
 */
export function findingItems(
	findings: ReviewedFinding[],
	annotations: PdfAnnotation[] | null
): FindingItem[] {
	const annotated = new Set(annotations?.map((a) => a.id));
	return findings.map((f) => {
		const id = findingKey(f);
		const state = reviewState(f);
		const quote = annotations === null && f.page !== null ? excerptQuote(f) : null;
		const facts = [
			SEVERITY[f.severity].label,
			f.hidden ? 'hidden' : null,
			f.excerpt && firstLine(f.excerpt)
		];
		return {
			id,
			page: f.page,
			annotation: annotated.has(id) ? id : undefined,
			target: quote && f.page !== null ? { page: f.page, quote, strict: true } : undefined,
			title: findingLabel(f.kind),
			description: facts.filter(Boolean).join(' · '),
			tone: state === 'open' ? ITEM_TONE[f.severity] : 'neutral',
			status: state,
			finding: f
		};
	});
}
