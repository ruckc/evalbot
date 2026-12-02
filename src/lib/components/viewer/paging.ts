// Turns wheel / trackpad / touch gestures into whole-page steps.
//
// Wheel: deltas are accumulated until they pass a threshold, then exactly one page is turned and the
// pager locks until the wheel has been quiet for a moment (a trackpad fling keeps sending decaying
// "momentum" events for a second or more; without the lock it would skip many pages). When the
// scroll container can scroll (a page taller than the viewport in fit-width mode, or a long text page),
// the wheel scrolls natively and only turns the page once the edge has been reached.

const THRESHOLD = 40; // px of accumulated delta for one page
const QUIET_MS = 160; // a gap this long ends a gesture
const MIN_LOCK_MS = 250;
const MAX_LOCK_MS = 2500; // a steady, continuous scroll still turns a page this often
const SWIPE_PX = 50;

export type Step = 1 | -1;

export class WheelPager {
	#acc = 0;
	#last = 0;
	#lockedAt = 0;
	#locked = false;

	constructor(private readonly onStep: (dir: Step) => void) {}

	/** Handles one wheel event on `scroller` (the element that may scroll natively). */
	handle(e: WheelEvent, scroller: HTMLElement) {
		if (e.ctrlKey) return; // pinch-zoom / ctrl+wheel: leave to the browser
		const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? scroller.clientHeight : 1;
		const dx = e.deltaX * unit;
		const dy = e.deltaY * unit;
		const d = Math.abs(dx) > Math.abs(dy) ? dx : dy;
		if (!d) return;
		const now = e.timeStamp || performance.now();

		// Native scrolling inside a page taller than the viewport, until its edge.
		const scrollable = scroller.scrollHeight > scroller.clientHeight + 1;
		if (scrollable && Math.abs(dy) >= Math.abs(dx)) {
			const atTop = scroller.scrollTop <= 0;
			const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1;
			if ((dy > 0 && !atBottom) || (dy < 0 && !atTop)) {
				// Treat as part of a gesture, so momentum reaching the edge doesn't also turn the page.
				this.#lock(now);
				this.#acc = 0;
				return;
			}
		}

		e.preventDefault();
		if (this.#locked) {
			const quiet = now - this.#last >= QUIET_MS;
			const held = now - this.#lockedAt;
			if ((quiet && held >= MIN_LOCK_MS) || held >= MAX_LOCK_MS) this.#locked = false;
			else {
				this.#last = now;
				return;
			}
		}
		if (Math.sign(d) !== Math.sign(this.#acc)) this.#acc = 0;
		this.#acc += d;
		this.#last = now;
		if (Math.abs(this.#acc) >= THRESHOLD) {
			const dir: Step = this.#acc > 0 ? 1 : -1;
			this.#acc = 0;
			this.#lock(now);
			this.onStep(dir);
		}
	}

	#lock(now: number) {
		if (!this.#locked) this.#lockedAt = now;
		this.#locked = true;
		this.#last = now;
	}

	reset() {
		this.#acc = 0;
		this.#locked = false;
	}
}

/** Tracks one touch and reports a swipe (left/up = next page, right/down = previous). */
export class SwipePager {
	#x = 0;
	#y = 0;
	#active = false;

	constructor(private readonly onStep: (dir: Step) => void) {}

	start(e: TouchEvent) {
		if (e.touches.length !== 1) {
			this.#active = false;
			return;
		}
		this.#active = true;
		this.#x = e.touches[0].clientX;
		this.#y = e.touches[0].clientY;
	}

	/** `vertical`: also treat vertical swipes as page turns (when the page doesn't scroll). */
	end(e: TouchEvent, vertical: boolean) {
		if (!this.#active || e.changedTouches.length !== 1) return;
		this.#active = false;
		if (window.getSelection()?.toString()) return; // selecting text, not swiping
		const dx = e.changedTouches[0].clientX - this.#x;
		const dy = e.changedTouches[0].clientY - this.#y;
		if (Math.abs(dx) >= SWIPE_PX && Math.abs(dx) > Math.abs(dy) * 1.5) this.onStep(dx < 0 ? 1 : -1);
		else if (vertical && Math.abs(dy) >= SWIPE_PX && Math.abs(dy) > Math.abs(dx) * 1.5)
			this.onStep(dy < 0 ? 1 : -1);
	}
}
