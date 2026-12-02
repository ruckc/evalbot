// Built-in judge persona presets, shared by the UI (preset picker) and server (defaults).
import type { JudgePersona, JudgeStance } from '#lib/types';

export interface PersonaPreset {
	id: string;
	name: string;
	summary: string; // one line for the picker
	persona: Omit<JudgePersona, 'presetId'>;
}

export const STANCES: { value: JudgeStance; label: string; description: string }[] = [
	{
		value: 'balanced',
		label: 'Balanced',
		description:
			'Credit what the document clearly supports; no benefit of the doubt, no penalty for style.'
	},
	{
		value: 'strict',
		label: 'Strict',
		description:
			'Award credit only for explicit, specific, verifiable statements. Implied or partial = no credit.'
	},
	{
		value: 'lenient',
		label: 'Lenient',
		description:
			'Give reasonable credit for clearly implied content, still citing evidence for every award.'
	},
	{
		value: 'skeptical',
		label: 'Skeptical',
		description:
			'Treat claims as unproven unless backed by specifics (names, numbers, dates, past results).'
	}
];

export const DEFAULT_PERSONA: JudgePersona = {
	presetId: 'impartial',
	role: '',
	stance: 'balanced',
	focus: '',
	instructions: ''
};

export const PERSONA_PRESETS: PersonaPreset[] = [
	{
		id: 'impartial',
		name: 'Impartial evaluator',
		summary: 'Neutral, rubric-literal grading (default).',
		persona: { role: '', stance: 'balanced', focus: '', instructions: '' }
	},
	{
		id: 'technical-sme',
		name: 'Technical SME',
		summary: 'Deep domain expert; probes feasibility and technical soundness.',
		persona: {
			role: 'Senior technical subject-matter expert in the domain of the proposals',
			stance: 'skeptical',
			focus:
				'technical feasibility, architecture, realistic timelines, specificity of methods and tools',
			instructions:
				'Distinguish concrete technical approaches from marketing language. Generic claims ("best practices", "modern tools") earn no credit without specifics.'
		}
	},
	{
		id: 'compliance-reviewer',
		name: 'Compliance reviewer',
		summary: 'Compliance-first; checks that requirements are explicitly addressed.',
		persona: {
			role: 'Procurement or grants lead responsible for compliance and a defensible selection',
			stance: 'strict',
			focus:
				'explicit compliance with stated requirements, commitments vs. aspirations, ambiguity that creates risk',
			instructions:
				'Only explicit commitments count. Note any statement that would be hard to hold the submitter to. Your scores must stand up to an audit or an appeal.'
		}
	},
	{
		id: 'program-manager',
		name: 'Program manager',
		summary: 'Execution-focused; staffing, schedule, risk and governance.',
		persona: {
			role: 'Experienced program manager who will oversee the selected vendor or grantee',
			stance: 'balanced',
			focus:
				'staffing and key personnel, schedule realism, risk management, reporting and governance',
			instructions:
				'Ask yourself whether you could actually manage this engagement from what is written.'
		}
	},
	{
		id: 'end-user',
		name: 'End-user advocate',
		summary: 'Represents the people who will use the result day to day.',
		persona: {
			role: 'Representative of the end users who will depend on the delivered service',
			stance: 'lenient',
			focus: 'user impact, service levels, support, training, transition disruption',
			instructions:
				'Weigh how the approach would feel for users, but still cite evidence for every award.'
		}
	},
	{
		id: 'devils-advocate',
		name: "Devil's advocate",
		summary: 'Actively looks for weaknesses, gaps and unsupported claims.',
		persona: {
			role: 'Red-team reviewer whose job is to find weaknesses',
			stance: 'skeptical',
			focus:
				'gaps, contradictions, unsupported claims, missing details, risks the submitter did not address',
			instructions:
				'Assume nothing. When a measure is borderline, explain what is missing. Never invent weaknesses that the text does not show.'
		}
	}
];

/** Old preset ids still stored on existing judges, mapped to their current ids. */
const PRESET_ALIASES: Record<string, string> = { 'contracting-officer': 'compliance-reviewer' };

export function findPersonaPreset(id: string | null | undefined): PersonaPreset | undefined {
	if (!id) return undefined;
	const key = PRESET_ALIASES[id] ?? id;
	return PERSONA_PRESETS.find((x) => x.id === key);
}

export function presetPersona(id: string): JudgePersona {
	const p = findPersonaPreset(id) ?? PERSONA_PRESETS[0];
	return { presetId: p.id, ...p.persona };
}
