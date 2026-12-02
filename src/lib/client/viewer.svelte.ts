// App-wide state of the in-app document viewer (one instance, hosted by the rubric layout).

import { untrack } from 'svelte';
import { evidenceFile } from '#lib/client/documents';
import type { EvalDocument, Evidence } from '#lib/types';

export interface ViewerTarget {
	doc: EvalDocument;
	/** File to show (defaults to the submission's first file). */
	fileId?: string;
	/** 1-based page within that file. */
	page?: number | null;
	/** Text to highlight on the page. */
	quote?: string | null;
}

class ViewerState {
	open = $state(false);
	target = $state<ViewerTarget | null>(null);
	/** Bumped on every show(), so the viewer re-applies the target even when it is unchanged. */
	seq = $state(0);

	/** Opens the viewer at a target (safe to call from an effect: reads nothing reactively). */
	show(t: ViewerTarget) {
		untrack(() => {
			this.target = t;
			this.seq++;
			this.open = true;
		});
	}

	close() {
		this.open = false;
	}
}

export const viewer = new ViewerState();

/** Opens the viewer at a piece of evidence (its file and page, with the quote highlighted). */
export function showEvidence(doc: EvalDocument, ev: Evidence) {
	viewer.show({ doc, fileId: evidenceFile(doc, ev.file)?.id, page: ev.page, quote: ev.quote });
}

/**
 * Click handler for links that also open the viewer: a plain left click opens it in place; middle-click,
 * ctrl/cmd/shift-click keep the link's default (open its URL in a new tab or window).
 */
export function inViewer(open: () => void) {
	return (e: MouseEvent) => {
		if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
		e.preventDefault();
		open();
	};
}
