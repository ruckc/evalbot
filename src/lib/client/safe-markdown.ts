// Hardening for model-written Markdown (judge rationales, assistant messages, proposal rationales).
// truss-markdown never injects HTML and never loads images, but it turns `![alt](url)` into a link to
// the image URL. Model text can be steered by a submission (prompt injection), so images become plain
// "[image: alt]" text and only http(s)/mailto links survive, opened with noopener/noreferrer/nofollow.

/** Link targets allowed in model text: http, https and mailto, without whitespace or control characters. */
// eslint-disable-next-line no-control-regex -- rejecting control characters is the point
const SAFE_HREF = /^(?:https?:\/\/|mailto:)[^\s\u0000-\u001f\u007f-\u009f]+$/i;

export function isSafeHref(href: string | null | undefined): boolean {
	return typeof href === 'string' && SAFE_HREF.test(href);
}

/** `rel` for every link in model text. */
export const SAFE_LINK_REL = 'noopener noreferrer nofollow';

// Same shape truss-markdown parses (`![alt](url)`), plus an optional title / angle-bracket URL.
const IMAGE = /!\[([^\]\n]*)\]\(\s*(?:<[^>\n]*>|[^()\s]*)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
// Reference-style images: ![alt][ref] and ![alt][]
const IMAGE_REF = /!\[([^\]\n]*)\]\[[^\]\n]*\]/g;

/** Escapes Markdown punctuation so the text renders literally. */
function escapeInline(s: string): string {
	return s.replace(/([\\`*_[\]()#>+.!~|<-])/g, '\\$1');
}

function imageText(alt: string): string {
	const a = alt.trim();
	return `\\[image${a ? `: ${escapeInline(a)}` : ''}\\]`;
}

/** Replaces images outside code with "[image: alt]" text (one prose segment). */
function rewriteProse(s: string): string {
	return s
		.replace(IMAGE, (_m, alt: string) => imageText(alt))
		.replace(IMAGE_REF, (_m, alt: string) => imageText(alt));
}

/** Splits a line run into code spans (kept verbatim) and prose (rewritten). */
function rewriteInline(s: string): string {
	let out = '';
	let i = 0;
	while (i < s.length) {
		const tick = s.indexOf('`', i);
		if (tick < 0) {
			out += rewriteProse(s.slice(i));
			break;
		}
		out += rewriteProse(s.slice(i, tick));
		let run = 1;
		while (s[tick + run] === '`') run++;
		const fence = '`'.repeat(run);
		const close = s.indexOf(fence, tick + run);
		if (close < 0) {
			// unmatched backticks: literal text
			out += s.slice(tick, tick + run);
			i = tick + run;
			continue;
		}
		out += s.slice(tick, close + run);
		i = close + run;
	}
	return out;
}

/**
 * Model Markdown made safe for display: images (inline and reference style) outside code become plain
 * "[image: alt]" text. Fenced code blocks and inline code are left untouched (they render as text).
 */
export function sanitizeModelMarkdown(text: string | null | undefined): string {
	if (!text) return '';
	const lines = text.split('\n');
	const out: string[] = [];
	let fence: string | null = null;
	let prose: string[] = [];
	const flush = () => {
		if (prose.length) out.push(rewriteInline(prose.join('\n')));
		prose = [];
	};
	for (const line of lines) {
		const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
		if (fence) {
			out.push(line);
			if (
				m &&
				m[1][0] === fence[0] &&
				m[1].length >= fence.length &&
				!line.trim().slice(m[1].length).trim()
			)
				fence = null;
			continue;
		}
		if (m) {
			flush();
			fence = m[1];
			out.push(line);
			continue;
		}
		prose.push(line);
	}
	flush();
	return out.join('\n');
}
