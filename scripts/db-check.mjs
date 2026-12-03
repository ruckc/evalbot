// Read-only health check of the EvalBot database: schema version, integrity, foreign keys, row counts.
// Usage: mise run db:check [path/to/evalbot.db]   (default: $EVALBOT_DATA_DIR/evalbot.db or data/evalbot.db)
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

const path = process.argv[2] ?? join(process.env.EVALBOT_DATA_DIR ?? 'data', 'evalbot.db');
const db = new DatabaseSync(path, { readOnly: true });
/** First column of the first row, as text. @param {string} sql */
const one = (sql) => String(Object.values(db.prepare(sql).get() ?? {})[0] ?? '');

console.log(`database:     ${path}`);
console.log(`user_version: ${one('PRAGMA user_version')}`);
console.log(`integrity:    ${one('PRAGMA integrity_check')}`);
console.log(`foreign keys: ${db.prepare('PRAGMA foreign_key_check').all().length} problem(s)`);
const tables = db
	.prepare(
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
	)
	.all()
	.map((r) => String(r.name));
for (const t of tables) console.log(`  ${t.padEnd(18)} ${one(`SELECT count(*) FROM "${t}"`)} rows`);
