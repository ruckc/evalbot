// Consistent snapshot of the EvalBot database into data/backups (VACUUM INTO; safe while the app runs).
// Usage: mise run db:backup [label]   → data/backups/evalbot-v<version>-<label|timestamp>.db
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const dataDir = process.env.EVALBOT_DATA_DIR ?? 'data';
const db = new DatabaseSync(join(dataDir, 'evalbot.db'));
const version = String(Object.values(db.prepare('PRAGMA user_version').get() ?? {})[0] ?? '0');
const label = (process.argv[2] ?? new Date().toISOString().replace(/[:.]/g, '-')).replace(
	/[^A-Za-z0-9_-]/g,
	'-'
);
const dir = join(dataDir, 'backups');
mkdirSync(dir, { recursive: true });
const out = join(dir, `evalbot-v${version}-${label}.db`);
db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
console.log(`backup written: ${out}`);
