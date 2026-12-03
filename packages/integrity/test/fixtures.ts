// Test helpers: hand-written PDFs and .docx packages exercising the hidden-content detectors.
// Used by the integrity specs only.
import { strToU8, zipSync } from 'fflate';

export const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

export interface PdfPageSpec {
	/** Raw content stream. Resources: font /F1 (Helvetica), image /Im1 (1×1 grey), /GSa (ca 0.5), /oc1 (OCG, off when `ocgOff`). */
	content: string;
	/** Raw annotation dictionaries (without the /Type /Annot prefix). */
	annots?: string[];
	/** MediaBox (default US Letter). */
	mediaBox?: [number, number, number, number];
}

export interface PdfSpec {
	pages: PdfPageSpec[];
	/** Document info dictionary entries (string values). */
	info?: Record<string, string>;
	/** Make the optional content group /oc1 off by default. */
	ocgOff?: boolean;
	/** Turn every optional content group off through the default config's /BaseState /OFF. */
	ocgBaseStateOff?: boolean;
	/** Extra ExtGState resources by name, e.g. { GS0: '/ca 0' } (dictionary body). */
	extGStates?: Record<string, string>;
	/** Extra solid-colour RGB image resources by name (w × h pixels of one colour, 0..255). */
	images?: Record<string, { width: number; height: number; rgb: [number, number, number] }>;
	/** Extra catalog entries (raw), e.g. `/OpenAction << /S /JavaScript /JS (app.alert(1)) >>`; `add` adds an object and returns its number. */
	catalog?: (add: (obj: string) => number) => string;
}

/** PDF literal string with escapes. */
export function pdfString(s: string): string {
	return `(${s.replace(/[\\()]/g, (c) => `\\${c}`)})`;
}

/** UTF-16BE hex string (for non-ASCII text in metadata/annotations). */
export function pdfUtf16(s: string): string {
	let hex = 'FEFF';
	for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).padStart(4, '0');
	return `<${hex}>`;
}

/** A text line: `BT /F1 <size> Tf <x> <y> Td (<text>) Tj ET` with optional prefix ops (colour, Tr…). */
export function textOp(text: string, x = 72, y = 720, size = 12, prefix = ''): string {
	return `BT ${prefix} /F1 ${size} Tf ${x} ${y} Td ${pdfString(text)} Tj ET`;
}

export function buildPdf(spec: PdfSpec): Uint8Array {
	const objs: string[] = [];
	const add = (o: string) => {
		objs.push(o);
		return objs.length;
	};
	const catalog = add('');
	const pagesId = add('');
	const font = add(
		'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'
	);
	const image = add(
		'<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 1 >>\nstream\n\x80\nendstream'
	);
	const gs = add('<< /Type /ExtGState /ca 0.5 >>');
	const extraGs = Object.entries(spec.extGStates ?? {}).map(
		([name, body]) => `/${name} ${add(`<< /Type /ExtGState ${body} >>`)} 0 R`
	);
	const extraImages = Object.entries(spec.images ?? {}).map(([name, im]) => {
		let px = '';
		for (let i = 0; i < im.width * im.height; i++) px += String.fromCharCode(...im.rgb);
		return `/${name} ${add(`<< /Type /XObject /Subtype /Image /Width ${im.width} /Height ${im.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${px.length} >>\nstream\n${px}\nendstream`)} 0 R`;
	});
	const ocg = add('<< /Type /OCG /Name (Hidden layer) >>');
	const pageIds: number[] = [];
	for (const p of spec.pages) {
		const content = add(`<< /Length ${p.content.length} >>\nstream\n${p.content}\nendstream`);
		const annots = (p.annots ?? []).map((a) => add(`<< /Type /Annot ${a} >>`));
		const box = p.mediaBox ?? [0, 0, 612, 792];
		pageIds.push(
			add(
				`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [${box.join(' ')}] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Im1 ${image} 0 R ${extraImages.join(' ')} >> /ExtGState << /GSa ${gs} 0 R ${extraGs.join(' ')} >> /Properties << /oc1 ${ocg} 0 R >> >> /Contents ${content} 0 R${annots.length ? ` /Annots [${annots.map((a) => `${a} 0 R`).join(' ')}]` : ''} >>`
			)
		);
	}
	const catalogExtra = spec.catalog ? ` ${spec.catalog(add)}` : '';
	objs[catalog - 1] =
		`<< /Type /Catalog /Pages ${pagesId} 0 R /OCProperties << /OCGs [${ocg} 0 R] /D << ${spec.ocgBaseStateOff ? '/BaseState /OFF' : spec.ocgOff ? `/OFF [${ocg} 0 R]` : `/ON [${ocg} 0 R]`} >> >>${catalogExtra} >>`;
	objs[pagesId - 1] =
		`<< /Type /Pages /Kids [${pageIds.map((i) => `${i} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
	const info = spec.info
		? add(
				`<< ${Object.entries(spec.info)
					.map(([k, v]) => `/${k} ${/^[\x20-\x7e]*$/.test(v) ? pdfString(v) : pdfUtf16(v)}`)
					.join(' ')} >>`
			)
		: null;
	let out = '%PDF-1.5\n';
	const offsets: number[] = [];
	objs.forEach((o, i) => {
		offsets.push(out.length);
		out += `${i + 1} 0 obj\n${o}\nendobj\n`;
	});
	const xref = out.length;
	out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
	for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
	out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R${info ? ` /Info ${info} 0 R` : ''} >>\nstartxref\n${xref}\n%%EOF\n`;
	// Latin-1 bytes (the content is ASCII apart from the image byte).
	return Uint8Array.from(out, (c) => c.charCodeAt(0) & 0xff);
}

// ---------------------------------------------------------------- DOCX

export interface DocxSpec {
	/** Inner XML of <w:body> (a <w:sectPr> with US Letter size is appended unless `sectPr` is given). */
	body: string;
	sectPr?: string;
	/** Raw <w:background …/> element. */
	background?: string;
	/** Inner XML of <w:comments>. */
	comments?: string;
	/** Inner XML of <w:styles>. */
	styles?: string;
	/** docProps/core.xml fields, e.g. { 'dc:title': 'x', 'dc:description': 'y' }. */
	core?: Record<string, string>;
	/** docProps/custom.xml properties (name → string value). */
	custom?: Record<string, string>;
	/** Inner XML of <w:hdr> / <w:ftr> parts (word/header1.xml…, word/footer1.xml…). */
	headers?: string[];
	footers?: string[];
	/** Other package parts (path → full XML), e.g. customXml/item1.xml; content type application/xml. */
	extraParts?: Record<string, string | Uint8Array>;
	/** Extra <Default …/> / <Override …/> elements of [Content_Types].xml. */
	contentTypes?: string[];
	/** Extra <Relationship …/> elements of word/_rels/document.xml.rels. */
	rels?: string[];
}

const esc = (s: string) =>
	s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A run: `<w:r><w:rPr>{rPr}</w:rPr><w:t>{text}</w:t></w:r>`. */
export function run(text: string, rPr = ''): string {
	return `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ''}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
}

/** A paragraph of runs (strings are plain runs). */
export function para(...runs: string[]): string {
	return `<w:p>${runs.map((r) => (r.startsWith('<') ? r : run(r))).join('')}</w:p>`;
}

const DRAWING_NS =
	'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';

/** An inline picture with alt text (wp:docPr descr/title). */
export function picture(descr: string, title = ''): string {
	return `<w:r><w:drawing><wp:inline><wp:extent cx="914400" cy="914400"/><wp:docPr id="1" name="Picture 1" descr="${esc(descr)}"${title ? ` title="${esc(title)}"` : ''}/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"/></a:graphic></wp:inline></w:drawing></w:r>`;
}

/** An anchored text box at (x, y) points relative to the page, size w × h points. */
export function textBox(text: string, x: number, y: number, w = 144, h = 72): string {
	const emu = (pt: number) => Math.round(pt * 12700);
	return `<w:r><w:drawing><wp:anchor behindDoc="0" simplePos="0" relativeHeight="1" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>${emu(x)}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>${emu(y)}</wp:posOffset></wp:positionV><wp:extent cx="${emu(w)}" cy="${emu(h)}"/><wp:docPr id="2" name="Text Box 2"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:txbx><w:txbxContent>${para(text)}</w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`;
}

export function buildDocx(spec: DocxSpec): Uint8Array {
	const ns = `xmlns:w="${W_NS}" ${DRAWING_NS}`;
	const files: Record<string, Uint8Array> = {};
	const ct = (kind: string) =>
		`application/vnd.openxmlformats-officedocument.wordprocessingml.${kind}+xml`;
	const overrides = [
		`<Override PartName="/word/document.xml" ContentType="${ct('document.main')}"/>`
	];
	const sect =
		spec.sectPr ??
		'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>';
	files['word/document.xml'] = strToU8(
		`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${ns}>${spec.background ?? ''}<w:body>${spec.body}${sect}</w:body></w:document>`
	);
	const rels: string[] = [...(spec.rels ?? [])];
	if (spec.comments != null) {
		files['word/comments.xml'] = strToU8(`<w:comments ${ns}>${spec.comments}</w:comments>`);
		overrides.push(`<Override PartName="/word/comments.xml" ContentType="${ct('comments')}"/>`);
		rels.push(
			'<Relationship Id="rIdC" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/>'
		);
	}
	for (const [what, list] of [
		['header', spec.headers ?? []],
		['footer', spec.footers ?? []]
	] as const)
		list.forEach((inner, i) => {
			const tag = what === 'header' ? 'w:hdr' : 'w:ftr';
			const name = `${what}${i + 1}.xml`;
			files[`word/${name}`] = strToU8(`<${tag} ${ns}>${inner}</${tag}>`);
			overrides.push(`<Override PartName="/word/${name}" ContentType="${ct(what)}"/>`);
			rels.push(
				`<Relationship Id="rId${what}${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${what}" Target="${name}"/>`
			);
		});
	for (const [path, xml] of Object.entries(spec.extraParts ?? {}))
		files[path] = typeof xml === 'string' ? strToU8(xml) : xml;
	overrides.push(...(spec.contentTypes ?? []));
	if (spec.styles != null) {
		files['word/styles.xml'] = strToU8(`<w:styles ${ns}>${spec.styles}</w:styles>`);
		overrides.push(`<Override PartName="/word/styles.xml" ContentType="${ct('styles')}"/>`);
	}
	if (rels.length)
		files['word/_rels/document.xml.rels'] = strToU8(
			`<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`
		);
	const pkgRels = [
		'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
	];
	if (spec.core) {
		files['docProps/core.xml'] = strToU8(
			`<?xml version="1.0" encoding="UTF-8"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/">${Object.entries(
				spec.core
			)
				.map(([k, v]) => `<${k}>${esc(v)}</${k}>`)
				.join('')}</cp:coreProperties>`
		);
		overrides.push(
			'<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
		);
		pkgRels.push(
			'<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
		);
	}
	if (spec.custom) {
		let pid = 2;
		files['docProps/custom.xml'] = strToU8(
			`<?xml version="1.0" encoding="UTF-8"?>\n<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">${Object.entries(
				spec.custom
			)
				.map(
					([k, v]) =>
						`<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="${pid++}" name="${esc(k)}"><vt:lpwstr>${esc(v)}</vt:lpwstr></property>`
				)
				.join('')}</Properties>`
		);
		overrides.push(
			'<Override PartName="/docProps/custom.xml" ContentType="application/vnd.openxmlformats-officedocument.custom-properties+xml"/>'
		);
		pkgRels.push(
			'<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties" Target="docProps/custom.xml"/>'
		);
	}
	files['[Content_Types].xml'] = strToU8(
		`<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`
	);
	files['_rels/.rels'] = strToU8(
		`<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${pkgRels.join('')}</Relationships>`
	);
	return zipSync(files);
}
