// Lazy loader for pdf.js (pdfjs-dist). Browser-only: imported dynamically when the document viewer
// opens, so the library, its worker and its data files stay out of the main bundle (and out of any
// server code).

import type { PDFDocumentLoadingTask } from 'pdfjs-dist';

export type PdfJs = typeof import('pdfjs-dist');

let loading: Promise<{ pdfjs: PdfJs; assets: typeof import('#lib/client/pdfjs-assets') }> | null =
	null;

function load() {
	loading ??= Promise.all([
		import('pdfjs-dist'),
		import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
		import('#lib/client/pdfjs-assets')
	])
		.then(([pdfjs, worker, assets]) => {
			pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
			return { pdfjs, assets };
		})
		.catch((e: unknown) => {
			loading = null; // allow a retry
			throw e;
		});
	return loading;
}

/** Loads pdf.js (once) and returns it. */
export async function loadPdfJs(): Promise<PdfJs> {
	return (await load()).pdfjs;
}

/**
 * Hardened pdf.js options for untrusted submissions: no `eval`-compiled font/function code (pdf.js 6
 * dropped that path and ignores the flag; kept so a downgrade stays safe), no XFA forms, no document
 * scripting (scripting needs a viewer-side scripting manager, which EvalBot never creates; it renders no
 * annotation layer either, so links and form actions in a PDF are never clickable).
 */
export const SAFE_PDF_OPTIONS = {
	isEvalSupported: false,
	enableXfa: false
} as const;

/**
 * Starts loading a PDF by URL (await `.promise` for the document; `.destroy()` releases it). CMaps,
 * standard fonts and wasm decoders come from the bundled assets.
 */
export async function openPdf(url: string): Promise<PDFDocumentLoadingTask> {
	const { pdfjs, assets } = await load();
	return pdfjs.getDocument({
		url,
		...assets.DATA_URLS,
		BinaryDataFactory: assets.BundledDataFactory,
		useWorkerFetch: false,
		...SAFE_PDF_OPTIONS
	});
}
