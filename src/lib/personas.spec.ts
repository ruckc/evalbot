import { describe, expect, it } from 'vitest';
import { findPersonaPreset, presetPersona } from './personas';
import { assistantPreset } from './assistant';

describe('preset aliases', () => {
	it('resolves legacy persona preset ids to their renamed presets', () => {
		expect(findPersonaPreset('contracting-officer')?.id).toBe('compliance-reviewer');
		expect(presetPersona('contracting-officer').presetId).toBe('compliance-reviewer');
		expect(findPersonaPreset('nope')).toBeUndefined();
	});
	it('resolves legacy assistant preset ids', () => {
		expect(assistantPreset('source-selection').id).toBe('defensible-selection');
	});
});
