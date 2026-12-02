// Small helpers shared by the API routes (server agent).
import { isHttpError, json } from '@sveltejs/kit';
import { z } from 'zod';
import { RepoError } from './repo';

export class HttpError extends Error {
	constructor(
		public status: number,
		message: string
	) {
		super(message);
	}
}

/** Parse + validate a JSON body (empty body → {}). Throws HttpError(400) on failure. */
export async function body<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
	let raw: unknown = {};
	const text = await request.text();
	if (text.trim()) {
		try {
			raw = JSON.parse(text);
		} catch {
			throw new HttpError(400, 'Invalid JSON body');
		}
	}
	const r = schema.safeParse(raw);
	if (!r.success) throw new HttpError(400, 'Invalid request: ' + z.prettifyError(r.error));
	return r.data;
}

/** adapter-node errors the body stream with a SvelteKitError(413) when BODY_SIZE_LIMIT is exceeded. */
function isTooLarge(e: unknown): boolean {
	for (let x: unknown = e, i = 0; x && i < 3; i++) {
		if (typeof x === 'object' && (x as { status?: unknown }).status === 413) return true;
		x = (x as { cause?: unknown }).cause;
	}
	return false;
}

/**
 * Read a multipart/form-data body. 413 when BODY_SIZE_LIMIT is exceeded; 400 when it isn't multipart.
 * Returns the form and its non-empty list of File values of `field`.
 */
export async function readUploads(
	request: Request,
	field = 'files'
): Promise<{ form: FormData; files: File[] }> {
	let form: FormData;
	try {
		form = await request.formData();
	} catch (e) {
		if (isTooLarge(e)) throw new HttpError(413, 'File too large: raise BODY_SIZE_LIMIT');
		throw new HttpError(400, `Expected multipart/form-data with field "${field}"`);
	}
	const files = form.getAll(field).filter((f): f is File => f instanceof File);
	if (!files.length) throw new HttpError(400, `No files uploaded (field "${field}")`);
	return { form, files };
}

export function notFound(what: string): never {
	throw new HttpError(404, `${what} not found`);
}

/**
 * Run a handler body, mapping HttpError/RepoError/ZodError to JSON `{ message }` responses.
 * Usage: `export const GET: RequestHandler = ({ params }) => respond(async () => json(...))`.
 */
export function respond(fn: () => Promise<Response> | Response): Promise<Response> {
	return (async () => {
		try {
			return await fn();
		} catch (e) {
			if (e instanceof HttpError || e instanceof RepoError) {
				return json({ message: e.message }, { status: e.status });
			}
			if (e instanceof z.ZodError) {
				return json({ message: 'Invalid data: ' + z.prettifyError(e) }, { status: 400 });
			}
			if (isHttpError(e)) return json({ message: e.body.message }, { status: e.status });
			if (e instanceof Response) return e;
			console.error('[api]', e);
			return json({ message: e instanceof Error ? e.message : 'Internal error' }, { status: 500 });
		}
	})();
}

// ---------- shared zod schemas ----------

export const providerSchema = z.enum(['anthropic', 'openai', 'gemini', 'openai-compatible']);

/** Max parallel calls to one provider. */
export const providerConcurrencySchema = z.number().int().min(1).max(32);

/** Judge persona (user-authored, trusted). */
export const personaSchema = z.object({
	presetId: z.string().nullable(),
	role: z.string().max(500),
	stance: z.enum(['strict', 'balanced', 'lenient', 'skeptical']),
	focus: z.string().max(500),
	instructions: z.string().max(4000)
});

export const levelSchema = z.object({
	score: z.number(),
	label: z.string(),
	descriptor: z.string().default('')
});

const measureSchema = z.object({
	question: z.string().min(1),
	kind: z.enum(['boolean', 'scale']),
	anchors: z.array(z.object({ value: z.number(), descriptor: z.string() })).default([]),
	maxValue: z.number().positive(),
	weight: z.number().nonnegative().default(1),
	evidenceGuidance: z.string().default('')
});

const criterionFields = {
	parentId: z.string().nullable(),
	title: z.string().min(1),
	description: z.string(),
	weight: z.number().nonnegative(),
	scaleMin: z.number(),
	scaleMax: z.number(),
	levels: z.array(levelSchema)
};

export const rubricEditSchema = z.discriminatedUnion('op', [
	z.object({
		op: z.literal('update_rubric'),
		patch: z
			.object({
				name: z.string().min(1),
				description: z.string(),
				context: z.string(),
				defaultLevels: z.array(levelSchema)
			})
			.partial()
	}),
	z.object({ op: z.literal('add_rubric_assumption'), text: z.string().min(1) }),
	z.object({ op: z.literal('remove_rubric_assumption'), assumptionId: z.string() }),
	z.object({
		op: z.literal('add_criterion'),
		criterion: z
			.object(criterionFields)
			.partial()
			.extend({ title: z.string().min(1) })
	}),
	z.object({
		op: z.literal('update_criterion'),
		criterionId: z.string(),
		patch: z
			.object({
				...criterionFields,
				order: z.number(),
				levelsMode: z.enum(['inherit', 'custom'])
			})
			.partial()
	}),
	z.object({
		op: z.literal('clone_criterion'),
		criterionId: z.string(),
		title: z.string().optional()
	}),
	z.object({ op: z.literal('remove_criterion'), criterionId: z.string() }),
	z.object({
		op: z.literal('add_criterion_assumption'),
		criterionId: z.string(),
		text: z.string().min(1)
	}),
	z.object({
		op: z.literal('remove_criterion_assumption'),
		criterionId: z.string(),
		assumptionId: z.string()
	}),
	z.object({
		op: z.literal('set_measures'),
		criterionId: z.string(),
		measures: z.array(measureSchema)
	})
]);

export const idList = z.array(z.string()).optional();
