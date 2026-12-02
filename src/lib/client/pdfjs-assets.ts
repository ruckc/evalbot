// pdf.js data files (CMaps, standard fonts, wasm decoders) bundled by Vite as hashed assets, and a
// pdf.js BinaryDataFactory that serves them by file name. Only loaded together with pdf.js itself.

const files = import.meta.glob<string>(
	[
		'/node_modules/pdfjs-dist/cmaps/*',
		'/node_modules/pdfjs-dist/standard_fonts/*',
		'/node_modules/pdfjs-dist/wasm/*'
	],
	{ query: '?url', import: 'default', eager: true }
);

const DIRS = {
	cMapUrl: 'cmaps',
	standardFontDataUrl: 'standard_fonts',
	wasmUrl: 'wasm'
} as const;

/** Base URLs passed to getDocument: placeholders, so pdf.js asks the factory for the files. */
export const DATA_URLS = {
	cMapUrl: 'pdfjs/cmaps/',
	standardFontDataUrl: 'pdfjs/standard_fonts/',
	wasmUrl: 'pdfjs/wasm/'
};

/**
 * pdf.js BinaryDataFactory (used when the worker can't fetch the files itself): resolves a requested
 * file name to its bundled asset URL.
 */
export class BundledDataFactory {
	async fetch({ kind, filename }: { kind: keyof typeof DIRS; filename: string }) {
		const url = files[`/node_modules/pdfjs-dist/${DIRS[kind]}/${filename}`];
		if (!url) throw new Error(`Unable to load ${kind} data: ${filename}`);
		const res = await fetch(url);
		if (!res.ok) throw new Error(`Unable to load ${kind} data: ${filename} (${res.status})`);
		return new Uint8Array(await res.arrayBuffer());
	}
}
