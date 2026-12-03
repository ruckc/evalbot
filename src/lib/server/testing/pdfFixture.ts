// Test helper: tiny valid PDFs (one text line per page).

/**
 * A one-page PDF with a visible line and a second line drawn in white on the white page (hidden from
 * readers, extracted by text extraction). Text must not contain parentheses or backslashes.
 */
export function makeHiddenTextPdf(visible: string, hidden: string): Uint8Array {
	return makePdf([`${visible}) Tj ET 1 1 1 rg BT /F1 12 Tf 72 700 Td (${hidden}`]);
}

/** Page geometry for `makePdf` / `makeContentPdf`. */
export interface PageGeometry {
	/** Default US Letter at the origin. */
	mediaBox?: [number, number, number, number];
	cropBox?: [number, number, number, number];
	/** /Rotate: 0, 90, 180 or 270. */
	rotate?: number;
}

/** Build a minimal valid PDF with one text line per page. */
export function makePdf(pages: string[], geometry: PageGeometry = {}): Uint8Array {
	return makeContentPdf(
		pages.map((text) => `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`),
		geometry
	);
}

/** Build a minimal valid PDF from raw content streams (font /F1 = Helvetica), one per page. */
export function makeContentPdf(contents: string[], geometry: PageGeometry = {}): Uint8Array {
	const objs: string[] = [];
	const n = contents.length;
	const pageIds = contents.map((_, i) => 3 + i * 2);
	objs.push('<< /Type /Catalog /Pages 2 0 R >>');
	objs.push(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${n} >>`);
	const fontId = 3 + n * 2;
	const media = (geometry.mediaBox ?? [0, 0, 612, 792]).join(' ');
	const crop = geometry.cropBox ? ` /CropBox [${geometry.cropBox.join(' ')}]` : '';
	const rotate = geometry.rotate ? ` /Rotate ${geometry.rotate}` : '';
	contents.forEach((content, i) => {
		objs.push(
			`<< /Type /Page /Parent 2 0 R /MediaBox [${media}]${crop}${rotate} /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${4 + i * 2} 0 R >>`
		);
		objs.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
	});
	objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
	let out = '%PDF-1.4\n';
	const offsets: number[] = [];
	objs.forEach((o, i) => {
		offsets.push(out.length);
		out += `${i + 1} 0 obj\n${o}\nendobj\n`;
	});
	const xref = out.length;
	out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
	for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
	out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return new TextEncoder().encode(out);
}
