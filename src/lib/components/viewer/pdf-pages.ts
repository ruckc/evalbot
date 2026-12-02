// Page cache for one open PDF: page proxies, page sizes, text content and rendered canvases (a small
// LRU, so adjacent pages rendered ahead of time flip instantly).

import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import type { TextContent } from 'pdfjs-dist/types/src/display/api';

/** Largest canvas we render (pixels); bigger renders are scaled down (browsers cap canvas area). */
const MAX_CANVAS_PIXELS = 16_000_000;
const MAX_CANVASES = 8;

export interface PageSize {
	/** CSS px at scale 1 (rotation applied). */
	w: number;
	h: number;
}

export class PdfPages {
	readonly pdf: PDFDocumentProxy;
	readonly fileId: string;
	readonly #task: PDFDocumentLoadingTask;
	#pages = new Map<number, Promise<PDFPageProxy>>();
	#texts = new Map<number, Promise<TextContent>>();
	#canvases = new Map<string, Promise<HTMLCanvasElement>>();
	#destroyed = false;

	constructor(task: PDFDocumentLoadingTask, pdf: PDFDocumentProxy, fileId: string) {
		this.#task = task;
		this.pdf = pdf;
		this.fileId = fileId;
	}

	get numPages() {
		return this.pdf.numPages;
	}

	page(n: number): Promise<PDFPageProxy> {
		let p = this.#pages.get(n);
		if (!p) {
			p = this.pdf.getPage(n);
			this.#pages.set(n, p);
			p.catch(() => this.#pages.delete(n));
		}
		return p;
	}

	async size(n: number): Promise<PageSize> {
		const vp = (await this.page(n)).getViewport({ scale: 1 });
		return { w: vp.width, h: vp.height };
	}

	text(n: number): Promise<TextContent> {
		let t = this.#texts.get(n);
		if (!t) {
			t = this.page(n).then((p) => p.getTextContent());
			this.#texts.set(n, t);
			t.catch(() => this.#texts.delete(n));
		}
		return t;
	}

	/** Plain strings of a page's text items (as the text layer lays them out). */
	async strings(n: number): Promise<string[]> {
		const tc = await this.text(n);
		return tc.items.map((i) => ('str' in i ? i.str : ''));
	}

	/** The page rendered at `scale` device pixels per PDF unit (cached). */
	canvas(n: number, scale: number): Promise<HTMLCanvasElement> {
		const key = `${n}@${scale.toFixed(3)}`;
		const hit = this.#canvases.get(key);
		if (hit) {
			// refresh LRU position
			this.#canvases.delete(key);
			this.#canvases.set(key, hit);
			return hit;
		}
		const p = this.#render(n, scale);
		this.#canvases.set(key, p);
		p.catch(() => this.#canvases.delete(key));
		while (this.#canvases.size > MAX_CANVASES) {
			const oldest = this.#canvases.keys().next().value;
			if (oldest === undefined) break;
			this.#canvases.delete(oldest);
		}
		return p;
	}

	async #render(n: number, scale: number): Promise<HTMLCanvasElement> {
		const page = await this.page(n);
		let vp = page.getViewport({ scale });
		const area = vp.width * vp.height;
		if (area > MAX_CANVAS_PIXELS)
			vp = page.getViewport({ scale: scale * Math.sqrt(MAX_CANVAS_PIXELS / area) });
		const canvas = document.createElement('canvas');
		canvas.width = Math.max(1, Math.floor(vp.width));
		canvas.height = Math.max(1, Math.floor(vp.height));
		if (this.#destroyed) throw new Error('Document closed');
		await page.render({ canvas, viewport: vp }).promise;
		return canvas;
	}

	destroy() {
		this.#destroyed = true;
		this.#canvases.clear();
		this.#texts.clear();
		this.#pages.clear();
		void this.#task.destroy();
	}
}
