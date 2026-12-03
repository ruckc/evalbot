import { describe, expect, it } from 'vitest';
import { isSafeHref, sanitizeModelMarkdown } from './safe-markdown';
import { parseInline } from '@ruckc/truss-markdown';

/** Inline nodes flattened to the link targets they would render. */
function hrefs(md: string): string[] {
	const out: string[] = [];
	const walk = (nodes: unknown[]) => {
		for (const n of nodes as { type: string; href?: string; children?: unknown[] }[]) {
			if (n.type === 'link' && n.href) out.push(n.href);
			if (n.children) walk(n.children);
		}
	};
	walk(parseInline(md));
	return out;
}

describe('sanitizeModelMarkdown', () => {
	it('turns images into plain "[image: alt]" text with no link', () => {
		const md = sanitizeModelMarkdown('See ![chart](https://evil.example/track.png?id=1) here');
		expect(md).not.toContain('evil.example');
		expect(md).toContain('\\[image: chart\\]');
		expect(hrefs(md)).toEqual([]);
	});

	it('handles empty alt, titles, angle brackets and reference images', () => {
		expect(sanitizeModelMarkdown('![](https://x.example/a.png)')).toBe('\\[image\\]');
		expect(sanitizeModelMarkdown('![a](<https://x.example/a b.png> "t")')).toBe('\\[image: a\\]');
		expect(sanitizeModelMarkdown('![logo][1]')).toBe('\\[image: logo\\]');
	});

	it('escapes markdown in the alt text so it cannot form a link', () => {
		const md = sanitizeModelMarkdown('![see (here) *now*](https://x.example/i.png)');
		expect(md).toBe('\\[image: see \\(here\\) \\*now\\*\\]');
		expect(hrefs(md)).toEqual([]);
		const text = (parseInline(md) as { type: string; value?: string }[])
			.map((n) => n.value ?? '')
			.join('');
		expect(text).toBe('[image: see (here) *now*]');
	});

	it('keeps code spans and fenced code untouched', () => {
		const src =
			'Use `![a](b)` inline\n\n```md\n![a](https://x.example/i.png)\n```\n\nafter ![z](u)';
		const out = sanitizeModelMarkdown(src);
		expect(out).toContain('`![a](b)`');
		expect(out).toContain('```md\n![a](https://x.example/i.png)\n```');
		expect(out).toContain('after \\[image: z\\]');
	});

	it('leaves ordinary links and text alone', () => {
		const src = 'Read [the spec](https://example.com/spec) and **bold**.';
		expect(sanitizeModelMarkdown(src)).toBe(src);
		expect(hrefs(sanitizeModelMarkdown(src))).toEqual(['https://example.com/spec']);
	});

	it('returns an empty string for nullish input', () => {
		expect(sanitizeModelMarkdown(null)).toBe('');
		expect(sanitizeModelMarkdown(undefined)).toBe('');
	});
});

describe('isSafeHref', () => {
	it('allows http, https and mailto only', () => {
		expect(isSafeHref('https://example.com/a')).toBe(true);
		expect(isSafeHref('http://example.com')).toBe(true);
		expect(isSafeHref('mailto:a@example.com')).toBe(true);
		expect(isSafeHref('javascript:alert(1)')).toBe(false);
		expect(isSafeHref('data:text/html,hi')).toBe(false);
		expect(isSafeHref('file:///etc/passwd')).toBe(false);
		expect(isSafeHref('/api/documents/x')).toBe(false);
		expect(isSafeHref('https://exa mple.com')).toBe(false);
		expect(isSafeHref('https://example.com/\u0085x')).toBe(false);
		expect(isSafeHref(null)).toBe(false);
	});
});
