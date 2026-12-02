// Client-side helpers for describing judge personas.

import { STANCES, findPersonaPreset, type PersonaPreset } from '#lib/personas';
import type { JudgePersona, JudgeStance } from '#lib/types';

export function findPreset(id: string | null | undefined): PersonaPreset | undefined {
	return findPersonaPreset(id);
}

export function stanceLabel(s: JudgeStance): string {
	return STANCES.find((x) => x.value === s)?.label ?? s;
}

/** True when the persona's fields are exactly its preset's. */
export function matchesPreset(p: JudgePersona): boolean {
	const preset = findPreset(p.presetId);
	if (!preset) return false;
	const q = preset.persona;
	return (
		p.role.trim() === q.role &&
		p.stance === q.stance &&
		p.focus.trim() === q.focus &&
		p.instructions.trim() === q.instructions
	);
}

/** "Technical SME", "Custom (based on Technical SME)" or "Custom". */
export function personaName(p: JudgePersona | null | undefined): string {
	if (!p) return 'Impartial evaluator';
	const preset = findPreset(p.presetId);
	if (preset && matchesPreset(p)) return preset.name;
	return preset ? `Custom (based on ${preset.name})` : 'Custom';
}

/** Short name for tight spots: the preset name, or "Custom". */
export function personaShortName(p: JudgePersona | null | undefined): string {
	if (!p) return 'Impartial evaluator';
	const preset = findPreset(p.presetId);
	return preset && matchesPreset(p) ? preset.name : 'Custom';
}

/** Tag intent per stance, so stances read at a glance. */
export const stanceIntent: Record<JudgeStance, 'neutral' | 'primary' | 'warning' | 'success'> = {
	balanced: 'neutral',
	strict: 'primary',
	lenient: 'success',
	skeptical: 'warning'
};
