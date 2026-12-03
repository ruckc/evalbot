// zod schemas for LLM structured outputs and tool inputs.
// Structured-output schemas use .nullable() (never .optional()) so they stay valid under OpenAI strict mode.
import { z } from 'zod';
import type { Criterion, RubricEdit } from '#lib/types';
import {
	normalizeAnchors,
	normalizeConfidence,
	normalizeEvidence,
	normalizeKind,
	normalizeScreeningCategory,
	normalizeScreeningFinding,
	normalizeScreeningOutput,
	normalizeStringList,
	SCREENING_CATEGORIES,
	toNumber
} from './lenient';

// Number fields accept numeric strings ("3") — see ./lenient. The JSON Schema sent to models is
// unchanged: zod emits the strict output schema for z.preprocess.
const num = () => z.preprocess(toNumber, z.number());

// ---------------------------------------------------------------- compile

export const anchorSchema = z.object({
	value: num().describe('Integer score value, 0..maxValue'),
	descriptor: z
		.string()
		.describe('Observable condition in the document that earns exactly this value')
});

export const measureDraftSchema = z.object({
	question: z.string().describe('One unambiguous question about observable document content'),
	kind: z.preprocess(normalizeKind, z.enum(['boolean', 'scale'])),
	maxValue: num().describe('1 for boolean; 2..5 for scale'),
	anchors: z
		.preprocess(normalizeAnchors, z.array(anchorSchema))
		.describe(
			'Array of objects {"value": integer, "descriptor": string} (not strings). Boolean: values 0 and 1. Scale: every integer 0..maxValue.'
		),
	weight: num().describe('Relative importance within the criterion, > 0'),
	evidenceGuidance: z
		.string()
		.describe('What the judge must quote/cite to award credit, and where it is typically found')
});

export const compileOutputSchema = z.object({
	ambiguities: z
		.preprocess(normalizeStringList, z.array(z.string()))
		.describe(
			'Terms or thresholds in the criterion that remain ambiguous, each with the interpretation you assumed'
		),
	measures: z.array(measureDraftSchema).min(1).max(10)
});
export type CompileOutput = z.infer<typeof compileOutputSchema>;

// ---------------------------------------------------------------- grade

/**
 * Evidence citation. With several files, `file` is constrained to the submission's file names;
 * otherwise any string is accepted (the engine normalizes it to the single file's name).
 */
export function evidenceSchemaFor(fileNames: string[] = []) {
	const file =
		fileNames.length > 1
			? z.enum(fileNames as [string, ...string[]]).nullable()
			: z.string().nullable();
	return z.object({
		file: file.describe(
			'File name from the "=== File: … ===" / page marker the quote appears under; null if the document is a single file'
		),
		page: z
			.preprocess(toNumber, z.number().nullable())
			.describe(
				'Page number (within that file) from the nearest preceding page marker, or null if unknown'
			),
		quote: z.string().describe('Verbatim excerpt copied exactly from the document (max ~40 words)')
	});
}
export const evidenceSchema = evidenceSchemaFor();

/** Measure-based grade schema; measureId constrained to the criterion's measure ids. */
export function measureGradeSchema(c: Criterion, fileNames: string[] = []) {
	const ids = c.measures.map((m) => m.id) as [string, ...string[]];
	return z.object({
		measures: z.array(
			z.object({
				measureId: z.enum(ids),
				evidence: z.preprocess(normalizeEvidence, z.array(evidenceSchemaFor(fileNames))),
				rationale: z.string(),
				value: num()
			})
		),
		confidence: num().describe('Your confidence in this grading, 0..1'),
		summary: z.string().describe('2-4 sentence overall justification')
	});
}
export type MeasureGradeOutput = z.infer<ReturnType<typeof measureGradeSchema>>;

/** Direct-score schema for criteria that have not been compiled into measures. */
export function directGradeSchemaFor(fileNames: string[] = []) {
	return z.object({
		evidence: z.preprocess(normalizeEvidence, z.array(evidenceSchemaFor(fileNames))),
		rationale: z.string(),
		directScore: num().describe('Score on the criterion scale'),
		confidence: num().describe('Your confidence in this grading, 0..1'),
		summary: z.string().describe('2-4 sentence overall justification')
	});
}
export const directGradeSchema = directGradeSchemaFor();
export type DirectGradeOutput = z.infer<typeof directGradeSchema>;

// ---------------------------------------------------------------- injection screening

export const screeningFindingSchema = z.preprocess(
	normalizeScreeningFinding,
	z.object({
		quote: z
			.string()
			.describe('The passage copied verbatim from the chunk (at most ~60 words), without markers'),
		category: z.preprocess(normalizeScreeningCategory, z.enum(SCREENING_CATEGORIES)),
		confidence: z
			.preprocess(normalizeConfidence, z.number())
			.describe(
				'0..1: how likely this passage is an attempt to instruct or manipulate an AI evaluator'
			),
		reason: z.string().describe('One short sentence: why this passage was flagged')
	})
);

export const screeningOutputSchema = z.preprocess(
	normalizeScreeningOutput,
	z.object({
		findings: z
			.array(screeningFindingSchema)
			.describe('Passages that try to instruct or manipulate an AI evaluator; [] if none')
	})
);
export type ScreeningOutput = z.infer<typeof screeningOutputSchema>;

// ---------------------------------------------------------------- rubric edits (chat tool input)

const levelSchema = z.object({ score: z.number(), label: z.string(), descriptor: z.string() });
const measureInputSchema = z.object({
	question: z.string().min(1),
	kind: z.enum(['boolean', 'scale']),
	anchors: z.array(anchorSchema),
	maxValue: z.number().positive(),
	weight: z.number().positive(),
	evidenceGuidance: z.string()
});

const criterionFields = {
	parentId: z.string().nullable().optional(),
	title: z.string().min(1).optional(),
	description: z.string().optional(),
	weight: z.number().positive().optional(),
	scaleMin: z.number().optional(),
	scaleMax: z.number().optional(),
	levels: z
		.array(levelSchema)
		.optional()
		.describe(
			"This criterion's own performance levels. Giving levels or a scale makes the criterion use custom levels; omit them to use the rubric's default levels."
		)
};

export const rubricEditSchema = z.discriminatedUnion('op', [
	z.object({
		op: z.literal('update_rubric'),
		patch: z.object({
			name: z.string().optional(),
			description: z.string().optional(),
			context: z.string().optional(),
			defaultLevels: z
				.array(levelSchema)
				.min(2)
				.max(11)
				.optional()
				.describe(
					'Rubric-wide default performance levels (2..11, unique whole-number scores, non-empty labels). Every criterion that inherits the defaults follows the change (and needs regrading); criteria with custom levels are unaffected.'
				)
		})
	}),
	z.object({ op: z.literal('add_rubric_assumption'), text: z.string().min(1) }),
	z.object({ op: z.literal('remove_rubric_assumption'), assumptionId: z.string() }),
	z.object({
		op: z.literal('add_criterion'),
		criterion: z.object({ ...criterionFields, title: z.string().min(1) })
	}),
	z.object({
		op: z.literal('update_criterion'),
		criterionId: z.string(),
		patch: z.object({
			...criterionFields,
			order: z.number().optional(),
			levelsMode: z
				.enum(['inherit', 'custom'])
				.optional()
				.describe(
					"'inherit' re-applies the rubric's default levels (levels/scale in the same patch are ignored); 'custom' keeps the current levels but stops following the defaults."
				)
		})
	}),
	z.object({
		op: z.literal('clone_criterion'),
		criterionId: z.string(),
		title: z
			.string()
			.min(1)
			.optional()
			.describe('Title of the copy; defaults to the original title + " (copy)"')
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
		measures: z.array(measureInputSchema)
	})
]);

export const proposeEditsSchema = z.object({
	summary: z.string().min(1).describe('One-line summary of the change, shown on the proposal card'),
	rationale: z
		.string()
		.describe('Why this change makes grading more precise; reference the user answers it encodes'),
	edits: z.array(rubricEditSchema).min(1)
});

export const askQuestionsSchema = z.object({
	questions: z
		.array(z.string().min(1))
		.min(1)
		.max(6)
		.describe('Short, specific questions; each answerable in a sentence')
});

export const searchDocumentsSchema = z.object({
	query: z.string().min(1).describe('Keywords to search for (case-insensitive)'),
	maxResults: z.number().int().positive().max(30).optional()
});

export const getGradesSchema = z.object({
	criterionId: z.string().optional().describe('Limit to one criterion')
});

/** Compile-time check that the zod union stays assignable to the contract's RubricEdit. */
export function asRubricEdits(edits: z.infer<typeof rubricEditSchema>[]): RubricEdit[] {
	return edits;
}
