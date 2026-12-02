// Vitest setup: never let a test open the real ./data database. Specs that need their own directory
// still set EVALBOT_DATA_DIR themselves (and closeDb()).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!process.env.EVALBOT_DATA_DIR) {
	process.env.EVALBOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'evalbot-vitest-'));
}
