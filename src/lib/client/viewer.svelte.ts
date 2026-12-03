// App-wide state of the in-app document viewer (one instance, hosted by the rubric layout).

import { untrack } from 'svelte';
import { evidenceFile } from '#lib/client/documents';
import { findingKey } from '#lib/client/integrity';
import type { EvalDocument, Evidence, ReviewedFinding } from '#lib/types';

export interface ViewerTarget {
	doc: EvalDocument;
	/** File to show (defaults to the submission's first file). */
	fileId?: string;
	/** 1-based page within that file. */
	page?: number | null;
	/** Text to highlight on the page. */
	quote?: string | null;
	/**
	 * Open the integrity findings panel (review mode). The panel also shows on its own when the
	 * submission has findings, unless the reader closed it.
	 */
	review?: boolean;
	/** Finding to open on (its fingerprint, else its id; see `findingKey`); implies `review`. */
	finding?: string | null;
}

/** A rectangle in PDF user space (origin bottom-left, y up). */
export type PdfBox = { x: number; y: number; width: number; height: number };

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

/** Opens the viewer in review mode on a submission's findings, optionally at one finding. */
export function showFindings(doc: EvalDocument, f?: ReviewedFinding | null) {
	viewer.show({
		doc,
		fileId: f?.fileId,
		page: f?.page ?? null,
		review: true,
		finding: f ? findingKey(f) : null
	});
}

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
