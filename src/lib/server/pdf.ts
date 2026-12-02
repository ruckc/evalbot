import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { extractText, getDocumentProxy } from 'unpdf';
import type { EvalDocument } from '#lib/types';
import { uploadPath } from './db';
import { sha256 } from './hash';
import * as repo from './repo';
import { publish } from './events';

/** Extract per-page text (1-based pages). */
export async function extractPages(bytes: Uint8Array): Promise<{ page: number; text: string }[]> {
	// pdf.js may transfer/detach the buffer; give it a copy.
	const pdf = await getDocumentProxy(new Uint8Array(bytes));
	try {
		const { text } = await extractText(pdf, { mergePages: false });
		return text.map((t, i) => ({ page: i + 1, text: t ?? '' }));
	} finally {
		await (pdf as unknown as { destroy?: () => Promise<void> }).destroy?.().catch(() => {});
	}
}

/**
 * Save the PDF to data/uploads/<docId>.pdf, extract per-page text, store pages, and set status
 * ready/error. Publishes `document` events (processing, then ready/error). Never throws for bad PDFs:
 * the returned document has status 'error' and an error message.
 */
export async function ingestPdf(
	rubricId: string,
	filename: string,
	bytes: Uint8Array
): Promise<EvalDocument> {
	const id = randomUUID();
	let doc = repo.createDocument({
		id,
		rubricId,
		filename,
		sizeBytes: bytes.byteLength,
		sha256: sha256(bytes)
	});
	publish(rubricId, { type: 'document', document: doc });
	try {
		writeFileSync(uploadPath(id), bytes);
		const pages = await extractPages(bytes);
		repo.setDocumentPages(id, pages);
		const chars = pages.reduce((a, p) => a + p.text.trim().length, 0);
		doc = repo.updateDocument(id, {
			pageCount: pages.length,
			status: 'ready',
			// Not fatal, but grading a scanned PDF without a text layer is pointless — surface it.
			error: chars === 0 ? 'No extractable text (scanned PDF? OCR it first).' : null
		});
	} catch (e) {
		doc = repo.updateDocument(id, {
			status: 'error',
			error: e instanceof Error ? e.message : String(e)
		});
	}
	publish(rubricId, { type: 'document', document: doc });
	return doc;
}
