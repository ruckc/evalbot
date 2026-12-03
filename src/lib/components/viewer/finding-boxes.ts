// Integrity finding locations on a rendered PDF page.
//
// The scanner (`@evalbot/integrity` pdf.ts) reports a finding's bbox in PDF default user space: the
// glyph boxes are built from the operator list's CTM starting at identity, so they are in the same
// coordinates as the page's /CropBox (pdf.js `page.view`), which may have a non-zero origin. pdf.js'
// viewport transform (`page.getViewport()`) maps exactly that space to the rendered page: it subtracts
// the view box origin, flips y and applies /Rotate. So converting both corners with
// `convertToViewportPoint` and normalizing gives the box on screen for any rotation and box origin.

/** The part of a pdf.js PageViewport used here. */
export interface ViewportLike {
	width: number;
	height: number;
	convertToViewportPoint(x: number, y: number): number[];
}

/** A rectangle in PDF user space (origin bottom-left, y up). */
export interface UserBox {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** A rectangle as fractions of the rendered page (left/top/width/height, 0..1 when on the page). */
export interface PageRect {
	l: number;
	t: number;
	w: number;
	h: number;
}

/** Whether every coordinate of a box is a finite number. */
export const validBox = (b: UserBox | null | undefined): b is UserBox =>
	!!b && [b.x, b.y, b.width, b.height].every(Number.isFinite);

/**
 * A user-space box as fractions of the viewport (so an overlay scales with the page), grown by `pad`
 * viewport units on each side to keep thin boxes visible.
 */
export function boxToPageRect(vp: ViewportLike, box: UserBox, pad = 2): PageRect {
	const { x, y, width, height } = box;
	const [x1, y1] = vp.convertToViewportPoint(x, y);
	const [x2, y2] = vp.convertToViewportPoint(x + width, y + height);
	const l = Math.min(x1, x2) - pad;
	const t = Math.min(y1, y2) - pad;
	return {
		l: l / vp.width,
		t: t / vp.height,
		w: (Math.abs(x2 - x1) + 2 * pad) / vp.width,
		h: (Math.abs(y2 - y1) + 2 * pad) / vp.height
	};
}

/** Whether a rect lies entirely outside the page (text placed off the page). */
export const rectOffPage = (r: PageRect) =>
	r.l + r.w <= 0 || r.t + r.h <= 0 || r.l >= 1 || r.t >= 1;

/**
 * Scroll position that brings `rect` (in px from the top of the scrolled content) into a viewport of
 * `viewH` px: centred (a box taller than the viewport is centred too, showing its middle). Clamped to
 * the scrollable range.
 */
export function scrollToShow(
	rect: { top: number; height: number },
	viewH: number,
	scrollH: number
): number {
	const target = rect.top + rect.height / 2 - viewH / 2;
	return Math.max(0, Math.min(Math.round(target), Math.max(0, scrollH - viewH)));
}
