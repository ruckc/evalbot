// Tolerant readers for Chat Completions responses from OpenAI-compatible servers.
//
// Some servers deviate from the OpenAI shape — e.g. `choices[0].message` is an ARRAY of messages,
// `content` is an array of parts ({type:'text', text}), the text sits at `choices[0].text`, or the
// body follows the Responses API (`output_text` / `output[].content[]`). These helpers accept all of
// those and return the assistant text, so a valid answer is never mistaken for an empty response.

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Text from a `content` value: string | parts[] | {text} | {value}. */
export function contentText(content: unknown): string {
	if (typeof content === 'string') return content;
	if (Array.isArray(content)) return content.map(contentText).join('');
	if (isObj(content)) {
		if (typeof content.text === 'string') return content.text;
		if (isObj(content.text) && typeof content.text.value === 'string') return content.text.value;
		if (typeof content.value === 'string') return content.value;
		if (typeof content.output_text === 'string') return content.output_text;
		if ('content' in content) return contentText(content.content);
	}
	return '';
}

/** The assistant message objects of a choice: `message` may be an object or an array of messages. */
function assistantMessages(choice: Obj): Obj[] {
	const m = choice.message ?? choice.messages;
	const list = Array.isArray(m) ? m.filter(isObj) : isObj(m) ? [m] : [];
	const assistants = list.filter((x) => x.role === undefined || x.role === 'assistant');
	return assistants.length ? assistants : list;
}

/** Assistant text from one choice, across known shapes. */
export function choiceText(choice: unknown): string {
	if (!isObj(choice)) return '';
	const fromMessages = assistantMessages(choice)
		.map((m) => contentText(m.content))
		.join('');
	if (fromMessages.trim()) return fromMessages;
	for (const k of ['text', 'content', 'output_text']) {
		const t = contentText(choice[k]);
		if (t.trim()) return t;
	}
	return fromMessages;
}

/** Assistant text from a whole response body (Chat Completions or Responses API shapes). */
export function responseText(res: unknown): string {
	if (!isObj(res)) return '';
	if (Array.isArray(res.choices) && res.choices.length) {
		const t = choiceText(res.choices[0]);
		if (t.trim()) return t;
	}
	if (typeof res.output_text === 'string' && res.output_text.trim()) return res.output_text;
	if (Array.isArray(res.output)) {
		const t = res.output
			.filter(isObj)
			.filter((o) => o.type === undefined || o.type === 'message')
			.map((o) => contentText(o.content))
			.join('');
		if (t.trim()) return t;
	}
	if (isObj(res.message)) return contentText(res.message.content); // Ollama /api/chat style
	return '';
}

/** A refusal message, if any, in either message shape. */
export function choiceRefusal(choice: unknown): string | null {
	if (!isObj(choice)) return null;
	for (const m of assistantMessages(choice)) {
		if (typeof m.refusal === 'string' && m.refusal.trim()) return m.refusal;
	}
	return null;
}

/** Whether the choice carries reasoning content (and possibly no answer). */
export function choiceHasReasoning(choice: unknown): boolean {
	if (!isObj(choice)) return false;
	return assistantMessages(choice).some((m) => !!(m.reasoning_content || m.reasoning));
}

/** Text from one streaming delta: `delta` may be an object or an array; content may be parts. */
export function deltaText(delta: unknown): string {
	if (Array.isArray(delta)) return delta.map(deltaText).join('');
	if (!isObj(delta)) return '';
	return contentText(delta.content);
}

/** Short description of a response's shape for error messages (keys only, no content). */
export function describeResponseShape(res: unknown): string {
	if (!isObj(res)) return `response body is ${Array.isArray(res) ? 'an array' : typeof res}`;
	const top = Object.keys(res).slice(0, 10).join(', ');
	const c0: unknown = Array.isArray(res.choices) ? (res.choices as unknown[])[0] : undefined;
	if (!isObj(c0)) return `top-level keys: ${top}; no choices[0]`;
	const m = c0.message;
	const mDesc = Array.isArray(m)
		? `message is an array of ${m.length}`
		: isObj(m)
			? `message keys: ${Object.keys(m).join(', ')}; content is ${Array.isArray(m.content) ? 'an array' : m.content === null ? 'null' : typeof m.content}`
			: `message is ${m === undefined ? 'missing' : typeof m}`;
	return `top-level keys: ${top}; choices[0] keys: ${Object.keys(c0).join(', ')}; ${mDesc}`;
}
