import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb, db, migrate, MIGRATIONS } from './db';
import { documentContentHash, judgeConfigHash } from './hash';
import { DEFAULT_PERSONA } from '#lib/personas';
import { DEFAULT_ASSISTANT } from '#lib/assistant';
import { buildMatrix } from './scoring';
import * as repo from './repo';
import { DEFAULT_LEVELS } from './levels';

let dir: string;
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'evalbot-mig-'));
	process.env.EVALBOT_DATA_DIR = dir;
	closeDb();
});
afterAll(() => {
	closeDb();
	rmSync(dir, { recursive: true, force: true });
});

describe('migration v1 → v2 (providers)', () => {
	it('creates one provider per distinct connection and re-points judges, keeping grades', () => {
		// Build a v1 database with data, as an existing install would have.
		const old = new DatabaseSync(join(dir, 'evalbot.db'));
		old.exec('PRAGMA foreign_keys = ON');
		migrate(old, 1);
		const t = '2026-01-01T00:00:00.000Z';
		const ins = old.prepare(
			`INSERT INTO judges (id,label,provider,model,base_url,api_key,enabled,temperature,max_concurrency,created_at)
			 VALUES (?,?,?,?,?,?,1,0,2,?)`
		);
		ins.run('j1', 'Opus', 'anthropic', 'claude-a', null, 'k1', t);
		ins.run('j2', 'Sonnet', 'anthropic', 'claude-b', null, 'k1', t);
		ins.run('j3', 'Opus other key', 'anthropic', 'claude-a', null, 'k2', t);
		ins.run(
			'j4',
			'Granite',
			'openai-compatible',
			'granite4:tiny-h',
			'http://localhost:11434/v1',
			null,
			t
		);
		old.exec(`INSERT INTO rubrics (id,name,created_at,updated_at) VALUES ('r','R','${t}','${t}');
			INSERT INTO criteria (id,rubric_id,title,updated_at) VALUES ('c','r','C','${t}');
			INSERT INTO documents (id,rubric_id,filename,size_bytes,sha256,status,uploaded_at) VALUES ('d','r','a.pdf',1,'s','ready','${t}');
			INSERT INTO grades (id,rubric_id,document_id,criterion_id,judge_id,criterion_hash,rubric_version,status,created_at,updated_at)
			  VALUES ('g','r','d','c','j4','h',1,'done','${t}','${t}');`);
		expect(
			Number((old.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
		).toBe(1);
		old.close();

		// Opening through db() runs the pending migrations.
		const d = db();
		expect(
			Number((d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
		).toBe(MIGRATIONS.length);
		const cols = (d.prepare('PRAGMA table_info(judges)').all() as { name: string }[]).map(
			(c) => c.name
		);
		expect(cols).toContain('provider_id');
		expect(cols).not.toContain('api_key');
		expect(cols).not.toContain('base_url');
		expect(cols).not.toContain('provider');

		const providers = repo.listProviders();
		expect(providers).toHaveLength(3);
		const byLabel = Object.fromEntries(providers.map((p) => [p.label, p]));
		expect(Object.keys(byLabel).sort()).toEqual([
			'Anthropic',
			'Anthropic 2',
			'Local (localhost:11434)'
		]);
		expect(byLabel['Anthropic'].exposedModels).toEqual(['claude-a', 'claude-b']);
		expect(byLabel['Anthropic'].apiKey).toBe('k1');
		expect(byLabel['Anthropic'].status).toBe('unknown');
		expect(byLabel['Anthropic 2'].apiKey).toBe('k2');
		expect(byLabel['Local (localhost:11434)'].baseUrl).toBe('http://localhost:11434/v1');

		const j4 = repo.getJudge('j4')!;
		expect(j4.provider).toBe('openai-compatible');
		expect(j4.baseUrl).toBe('http://localhost:11434/v1');
		expect(j4.model).toBe('granite4:tiny-h');
		expect(repo.getJudge('j3')!.apiKey).toBe('k2');
		expect(repo.listJudges()).toHaveLength(4);
		// grades survive the migration
		expect(repo.listGrades('r')).toHaveLength(1);
		// FK is RESTRICT
		expect(() => d.prepare('DELETE FROM providers WHERE id = ?').run(j4.providerId)).toThrow();
		expect(d.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
	});
});

describe('migration v2 → v3 (judge personas, per-provider concurrency)', () => {
	it('adds default personas, backfills judge_hash so old grades stay fresh, moves maxConcurrency to providers', () => {
		closeDb();
		const dir3 = mkdtempSync(join(tmpdir(), 'evalbot-mig3-'));
		process.env.EVALBOT_DATA_DIR = dir3;
		try {
			const old = new DatabaseSync(join(dir3, 'evalbot.db'));
			old.exec('PRAGMA foreign_keys = ON');
			migrate(old, 2);
			const t = '2026-01-01T00:00:00.000Z';
			old.exec(`
			INSERT INTO providers (id,label,kind,base_url,exposed_models,created_at)
			  VALUES ('pl','Local','openai-compatible','http://localhost:11434/v1','["g"]','${t}'),
			         ('pa','Anthropic','anthropic',NULL,'["c"]','${t}'),
			         ('pe','Empty local','openai-compatible','http://h:1/v1','[]','${t}'),
			         ('po','Empty OpenAI','openai',NULL,'[]','${t}');
			INSERT INTO judges (id,label,provider_id,model,enabled,temperature,max_concurrency,created_at)
			  VALUES ('j1','G1','pl','g',1,0,1,'${t}'), ('j2','G2','pl','g',1,0.2,3,'${t}'),
			         ('j3','Claude','pa','c',1,0,2,'${t}');
			INSERT INTO rubrics (id,name,created_at,updated_at) VALUES ('r','R','${t}','${t}');
			INSERT INTO documents (id,rubric_id,filename,size_bytes,page_count,sha256,status,uploaded_at)
			  VALUES ('d','r','a.pdf',1,1,'s','ready','${t}');
			`);
			old.close();

			const d = db();
			expect(
				Number((d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
			).toBe(MIGRATIONS.length);
			const judgeCols = (d.prepare('PRAGMA table_info(judges)').all() as { name: string }[]).map(
				(c) => c.name
			);
			expect(judgeCols).toContain('persona');
			expect(judgeCols).not.toContain('max_concurrency');

			// providers.max_concurrency = MAX of its judges' old value, else the kind default
			const pc = Object.fromEntries(repo.listProviders().map((p) => [p.id, p.maxConcurrency]));
			expect(pc).toEqual({ pl: 3, pa: 2, pe: 1, po: 4 });

			for (const j of repo.listJudges()) expect(j.persona).toEqual(DEFAULT_PERSONA);
			expect(repo.listJudges()).toHaveLength(3);
		} finally {
			closeDb();
			rmSync(dir3, { recursive: true, force: true });
		}
	});

	it('backfilled grades are not stale after the migration; a persona change makes only that judge stale', () => {
		closeDb();
		const dir4 = mkdtempSync(join(tmpdir(), 'evalbot-mig3b-'));
		process.env.EVALBOT_DATA_DIR = dir4;
		try {
			// Build real data on a fresh (current) db through the repo, then rewind it to v2's shape.
			db();
			const p = repo.createProvider({
				label: 'Local',
				kind: 'openai-compatible',
				baseUrl: 'http://localhost:11434/v1',
				exposedModels: ['g']
			});
			const j1 = repo.createJudge({ label: 'G1', providerId: p.id, model: 'g' });
			const j2 = repo.createJudge({ label: 'G2', providerId: p.id, model: 'g', temperature: 0.2 });
			const r = repo.createRubric({ name: 'R' });
			const c = repo.applyEdits(r.id, [{ op: 'add_criterion', criterion: { title: 'L' } }], {
				summary: 'add',
				source: 'editor'
			}).criteria[0];
			const doc = repo.createDocument({
				rubricId: r.id,
				filename: 'a.pdf',
				sizeBytes: 1,
				sha256: 's'
			});
			repo.updateDocument(doc.id, { status: 'ready', pageCount: 1 });
			const t = new Date().toISOString();
			for (const j of [j1, j2])
				repo.upsertGrade({
					id: `g-${j.id}`,
					rubricId: r.id,
					documentId: doc.id,
					criterionId: c.id,
					judgeId: j.id,
					criterionHash: c.hash,
					judgeHash: 'ignored',
					documentHash: doc.contentHash,
					rubricVersion: 1,
					status: 'done',
					measureResults: [],
					score: 2,
					normalized: 0.5,
					confidence: 1,
					summary: '',
					error: null,
					durationMs: 1,
					createdAt: t,
					updatedAt: t
				});
			const d = db();
			// rewind to the v2 schema (undo v13, v12, v11, v10, v9, v8, v7, v6, v5, then v3)
			d.exec(`
			DROP TABLE finding_reviews;
			ALTER TABLE providers DROP COLUMN max_doc_chars;
			ALTER TABLE document_files DROP COLUMN excluded;
			DROP TABLE report_summaries;
			ALTER TABLE judges DROP COLUMN batch_criteria;
			ALTER TABLE judges DROP COLUMN max_output_tokens;
			DROP TABLE document_findings;
			DROP TABLE file_scans;
			ALTER TABLE documents DROP COLUMN screening_status;
			ALTER TABLE documents DROP COLUMN screening_at;
			ALTER TABLE documents DROP COLUMN screening_error;
			ALTER TABLE documents DROP COLUMN screening_hash;
			DROP TABLE queue_items;
			DROP TABLE queue_state;
			ALTER TABLE documents DROP COLUMN content_hash;
			ALTER TABLE documents DROP COLUMN source_path;
			ALTER TABLE grades DROP COLUMN document_hash;
			DROP TABLE llm_payloads;
			ALTER TABLE rubrics DROP COLUMN default_levels;
			ALTER TABLE criteria DROP COLUMN levels_mode;
			DROP TABLE llm_requests;
			DROP TABLE document_pages;
			CREATE TABLE document_pages (document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
				page INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY (document_id, page));
			DROP TABLE document_files;
			ALTER TABLE documents DROP COLUMN source;
			ALTER TABLE documents DROP COLUMN skipped;
			ALTER TABLE judges ADD COLUMN max_concurrency INTEGER NOT NULL DEFAULT 2;
			ALTER TABLE judges DROP COLUMN persona;
			DROP INDEX grades_judge;
			ALTER TABLE grades DROP COLUMN judge_hash;
			ALTER TABLE providers DROP COLUMN max_concurrency;
			ALTER TABLE providers DROP COLUMN structured_output;
			PRAGMA user_version = 2;
			`);
			closeDb();

			db(); // migrates v2 → v3
			const grades = repo.listGrades(r.id);
			expect(grades).toHaveLength(2);
			const expected = judgeConfigHash({
				provider: 'openai-compatible',
				model: 'g',
				temperature: 0,
				persona: DEFAULT_PERSONA
			});
			expect(grades.find((g) => g.judgeId === j1.id)!.judgeHash).toBe(expected);
			for (const g of grades) expect(g.judgeHash).toBe(repo.getJudge(g.judgeId)!.configHash);
			expect(buildMatrix(r.id).cells.every((x) => !x.stale)).toBe(true);
			expect(repo.getProvider(p.id)!.maxConcurrency).toBe(2);

			repo.updateJudge(j1.id, {
				persona: { ...DEFAULT_PERSONA, presetId: null, stance: 'strict' }
			});
			expect(repo.countJudgeStaleGrades(j1.id)).toBe(1);
			expect(repo.countJudgeStaleGrades(j2.id)).toBe(0);
			expect(buildMatrix(r.id).cells[0].stale).toBe(true);
		} finally {
			closeDb();
			rmSync(dir4, { recursive: true, force: true });
		}
	});
});

describe('migration v3 → v4 (independent assistant)', () => {
	const t = '2026-01-01T00:00:00.000Z';
	/** A fresh v3 database with one provider and the given judges + stored settings. */
	function v3(
		judges: [id: string, enabled: 0 | 1, model: string, temp: number, at: string][],
		settings?: object
	) {
		const d = new DatabaseSync(':memory:');
		migrate(d, 3);
		d.prepare(
			`INSERT INTO providers (id,label,kind,base_url,exposed_models,created_at) VALUES ('p','Ollama','openai-compatible','http://x/v1','["m1","m2"]',?)`
		).run(t);
		const ins = d.prepare(
			'INSERT INTO judges (id,label,provider_id,model,enabled,temperature,created_at) VALUES (?,?,?,?,?,?,?)'
		);
		for (const [id, enabled, model, temp, at] of judges)
			ins.run(id, id, 'p', model, enabled, temp, at);
		if (settings)
			d.prepare("INSERT INTO settings (key, value) VALUES ('app', ?)").run(
				JSON.stringify(settings)
			);
		return d;
	}
	const read = (d: DatabaseSync) => {
		const r = d.prepare("SELECT value FROM settings WHERE key = 'app'").get() as
			{ value: string } | undefined;
		return r ? (JSON.parse(r.value) as Record<string, unknown>) : undefined;
	};
	const later = '2026-02-01T00:00:00.000Z';

	it('copies provider/model/temperature from the judge assistantJudgeId pointed at', () => {
		const d = v3(
			[
				['j1', 1, 'm1', 0, t],
				['j2', 1, 'm2', 0.4, later]
			],
			{ assistantJudgeId: 'j2', globalConcurrency: 7, disagreementThreshold: 0.3 }
		);
		migrate(d, 4);
		expect(
			Number((d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
		).toBe(4);
		expect(read(d)).toEqual({
			globalConcurrency: 7,
			disagreementThreshold: 0.3,
			assistant: { ...DEFAULT_ASSISTANT, providerId: 'p', model: 'm2', temperature: 0.4 }
		});
	});

	it('falls back to the first enabled judge when the reference is missing or dangling', () => {
		for (const settings of [{ assistantJudgeId: 'gone' }, { assistantJudgeId: null }, undefined]) {
			const d = v3(
				[
					['off', 0, 'm2', 0.9, '2025-01-01T00:00:00.000Z'],
					['j2', 1, 'm2', 0.2, later],
					['j1', 1, 'm1', 0.1, t]
				],
				settings
			);
			migrate(d);
			const s = read(d)!;
			expect(s).not.toHaveProperty('assistantJudgeId');
			expect(s.assistant).toEqual({
				...DEFAULT_ASSISTANT,
				providerId: 'p',
				model: 'm1',
				temperature: 0.1
			});
		}
	});

	it('uses DEFAULT_ASSISTANT when no judge is enabled', () => {
		const d = v3([['off', 0, 'm1', 0, t]], { assistantJudgeId: null, globalConcurrency: 2 });
		migrate(d);
		expect(read(d)).toEqual({ globalConcurrency: 2, assistant: DEFAULT_ASSISTANT });
		const empty = v3([]);
		migrate(empty);
		expect(read(empty)).toBeUndefined(); // nothing stored → defaults at read time
	});
});

describe('migration v4 → v5 (multi-file submissions)', () => {
	it('gives every document one file, re-keys pages by file and keeps legacy uploads + grades working', () => {
		closeDb();
		const dir5 = mkdtempSync(join(tmpdir(), 'evalbot-mig5-'));
		process.env.EVALBOT_DATA_DIR = dir5;
		try {
			const old = new DatabaseSync(join(dir5, 'evalbot.db'));
			old.exec('PRAGMA foreign_keys = ON');
			migrate(old, 4);
			const t = '2026-01-01T00:00:00.000Z';
			old.exec(`
			INSERT INTO providers (id,label,kind,exposed_models,created_at) VALUES ('p','A','anthropic','["m"]','${t}');
			INSERT INTO judges (id,label,provider_id,model,enabled,temperature,created_at) VALUES ('j','J','p','m',1,0,'${t}');
			INSERT INTO rubrics (id,name,created_at,updated_at) VALUES ('r','R','${t}','${t}');
			INSERT INTO criteria (id,rubric_id,title,updated_at) VALUES ('c','r','C','${t}');
			INSERT INTO documents (id,rubric_id,filename,size_bytes,page_count,sha256,status,error,uploaded_at)
			  VALUES ('d1','r','proposal.pdf',123,2,'sha1','ready',NULL,'${t}'),
			         ('d2','r','broken.pdf',5,0,'sha2','error','Invalid PDF','${t}'),
			         ('d3','r','stuck.pdf',7,0,'sha3','processing',NULL,'${t}');
			INSERT INTO document_pages (document_id,page,text) VALUES ('d1',1,'first page'),('d1',2,'second page');
			INSERT INTO grades (id,rubric_id,document_id,criterion_id,judge_id,criterion_hash,rubric_version,status,measure_results,created_at,updated_at)
			  VALUES ('g','r','d1','c','j','h',1,'done','[{"measureId":"direct","value":1,"rationale":"","evidence":[{"page":2,"quote":"second page","verified":true}]}]','${t}','${t}');
			`);
			old.close();
			mkdirSync(join(dir5, 'uploads'), { recursive: true });
			writeFileSync(join(dir5, 'uploads', 'd1.pdf'), '%PDF-legacy');

			const d = db();
			expect(
				Number((d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
			).toBe(MIGRATIONS.length);
			const doc = repo.getDocument('d1')!;
			expect(doc).toMatchObject({ source: 'pdf', skipped: [], pageCount: 2, status: 'ready' });
			expect(doc.files).toEqual([
				{
					id: doc.files[0].id,
					documentId: 'd1',
					filename: 'proposal.pdf',
					archivePath: null,
					order: 0,
					kind: 'pdf',
					pageBasis: 'pdf',
					sizeBytes: 123,
					pageCount: 2,
					sha256: 'sha1',
					status: 'ready',
					error: null,
					excluded: false
				}
			]);
			expect(repo.getDocumentPages('d1')).toEqual([
				{ fileId: doc.files[0].id, fileName: 'proposal.pdf', page: 1, text: 'first page' },
				{ fileId: doc.files[0].id, fileName: 'proposal.pdf', page: 2, text: 'second page' }
			]);
			// legacy storage path still resolves to the old upload
			expect(repo.getDocumentFile('d1', doc.files[0].id)!.path).toBe(
				join(dir5, 'uploads', 'd1.pdf')
			);
			expect(repo.getDocument('d2')!.files[0]).toMatchObject({
				status: 'error',
				error: 'Invalid PDF'
			});
			expect(repo.getDocument('d3')!.files[0]).toMatchObject({ status: 'error' });
			// old evidence has no `file` → null
			expect(repo.listGrades('r')[0].measureResults[0].evidence).toEqual([
				{ file: null, page: 2, quote: 'second page', verified: true }
			]);
			const pageCols = (
				d.prepare('PRAGMA table_info(document_pages)').all() as { name: string }[]
			).map((c) => c.name);
			expect(pageCols).toEqual(['document_id', 'file_id', 'page', 'text']);
			expect(d.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
			// cascade: deleting the document removes files, pages and the legacy upload
			repo.deleteDocument('d1');
			expect(
				d.prepare("SELECT COUNT(*) n FROM document_files WHERE document_id='d1'").get()
			).toEqual(expect.objectContaining({ n: 0 }));
			expect(
				d.prepare("SELECT COUNT(*) n FROM document_pages WHERE document_id='d1'").get()
			).toEqual(expect.objectContaining({ n: 0 }));
			expect(existsSync(join(dir5, 'uploads', 'd1.pdf'))).toBe(false);
		} finally {
			closeDb();
			rmSync(dir5, { recursive: true, force: true });
		}
	});
});

describe('migration v5 → v6 (LLM request log)', () => {
	it('adds llm_requests with token columns and indexes, leaving existing data alone', () => {
		const d = new DatabaseSync(':memory:');
		migrate(d, 5);
		d.exec(`INSERT INTO rubrics (id, name, created_at, updated_at) VALUES ('r', 'R', 't', 't')`);
		migrate(d, 6);
		expect(
			Number((d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
		).toBe(6);
		const cols = (d.prepare('PRAGMA table_info(llm_requests)').all() as { name: string }[]).map(
			(c) => c.name
		);
		for (const c of [
			'id',
			'started_at',
			'purpose',
			'provider_kind',
			'judge_label',
			'retry_wait_ms',
			'input_tokens',
			'output_tokens',
			'cached_input_tokens',
			'cache_write_tokens',
			'reasoning_tokens'
		])
			expect(cols).toContain(c);
		const idx = (d.prepare('PRAGMA index_list(llm_requests)').all() as { name: string }[]).map(
			(i) => i.name
		);
		expect(idx).toEqual(
			expect.arrayContaining([
				'llm_requests_started',
				'llm_requests_provider',
				'llm_requests_judge',
				'llm_requests_rubric',
				'llm_requests_purpose'
			])
		);
		expect(d.prepare('SELECT COUNT(*) n FROM rubrics').get()).toEqual(
			expect.objectContaining({ n: 1 })
		);
		d.close();
	});
});

describe('migration v6 → v7 (default levels + inheritance)', () => {
	it('gives rubrics the generic default levels and marks criteria with exactly those levels as inheriting', () => {
		const d = new DatabaseSync(':memory:');
		migrate(d, 6);
		d.exec(`INSERT INTO rubrics (id, name, created_at, updated_at) VALUES ('r', 'R', 't', 't')`);
		const ins = d.prepare(
			`INSERT INTO criteria (id, rubric_id, title, scale_min, scale_max, levels, hash, updated_at)
			 VALUES (?, 'r', ?, ?, ?, ?, ?, 't')`
		);
		const generic = JSON.stringify(DEFAULT_LEVELS);
		const relabelled = JSON.stringify(
			DEFAULT_LEVELS.map((l, i) => (i === 2 ? { ...l, label: 'Adequate' } : l))
		);
		ins.run('same', 'Same', 0, 4, generic, 'h1');
		ins.run('scale', 'Other scale', 0, 5, generic, 'h2');
		ins.run('label', 'Other label', 0, 4, relabelled, 'h3');
		ins.run('fewer', 'Fewer', 0, 4, JSON.stringify(DEFAULT_LEVELS.slice(0, 4)), 'h4');
		ins.run('empty', 'Empty', 0, 4, '[]', 'h5');
		migrate(d, 7);
		expect(
			Number((d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
		).toBe(7);
		const r = d.prepare('SELECT default_levels FROM rubrics').get() as { default_levels: string };
		expect(JSON.parse(r.default_levels)).toEqual(DEFAULT_LEVELS);
		const rows = d.prepare('SELECT id, levels_mode, levels, hash FROM criteria').all() as {
			id: string;
			levels_mode: string;
			levels: string;
			hash: string;
		}[];
		const mode = Object.fromEntries(rows.map((x) => [x.id, x.levels_mode]));
		expect(mode).toEqual({
			same: 'inherit',
			scale: 'custom',
			label: 'custom',
			fewer: 'custom',
			empty: 'custom'
		});
		// levels and hashes untouched → no grade becomes stale
		expect(rows.find((x) => x.id === 'label')!.levels).toBe(relabelled);
		expect(rows.map((x) => x.hash).sort()).toEqual(['h1', 'h2', 'h3', 'h4', 'h5']);
		d.close();
	});
});

describe('migration v7 → v8 (raw payload capture)', () => {
	it('adds llm_payloads (cascading with their request) and llm_requests.payload_count = 0', () => {
		const d = new DatabaseSync(':memory:');
		d.exec('PRAGMA foreign_keys = ON');
		migrate(d, 7);
		d.exec(`INSERT INTO llm_requests (id, started_at, purpose, provider_kind, status)
			VALUES ('q1', '2026-01-01T00:00:00Z', 'grade', 'openai', 'ok')`);
		migrate(d, 8);
		expect(
			Number((d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
		).toBe(8);
		expect(d.prepare('SELECT payload_count FROM llm_requests').get()).toEqual({ payload_count: 0 });
		const cols = (d.prepare('PRAGMA table_info(llm_payloads)').all() as { name: string }[]).map(
			(c) => c.name
		);
		expect(cols).toEqual([
			'request_id',
			'attempt',
			'reason',
			'method',
			'url',
			'request_headers',
			'request_body',
			'response_status',
			'response_headers',
			'response_body',
			'error',
			'started_at',
			'duration_ms',
			'request_bytes',
			'response_bytes',
			'truncated',
			'stored_bytes'
		]);
		d.exec(`INSERT INTO llm_payloads (request_id, attempt, reason, method, url, started_at)
			VALUES ('q1', 1, 'initial', 'POST', 'http://x', '2026-01-01T00:00:00Z')`);
		d.exec(`DELETE FROM llm_requests WHERE id = 'q1'`);
		expect(d.prepare('SELECT COUNT(*) AS n FROM llm_payloads').get()).toEqual({ n: 0 });
		d.close();
	});
});

describe('migration v8 → v9 (structured-output mode)', () => {
	it("gives every provider structuredOutput 'auto' and judges carry it", () => {
		const d = new DatabaseSync(':memory:');
		migrate(d, 8);
		d.exec(`INSERT INTO providers (id, label, kind, base_url, created_at)
			VALUES ('p', 'Local', 'openai-compatible', 'http://x/v1', 't')`);
		migrate(d, 9);
		expect(d.prepare('SELECT structured_output FROM providers').get()).toEqual({
			structured_output: 'auto'
		});
		d.close();
	});

	it('round-trips through the repo (create, patch, judge denormalization)', () => {
		const p = repo.createProvider({
			label: 'SO',
			kind: 'openai-compatible',
			baseUrl: 'http://x/v1',
			exposedModels: ['m']
		});
		expect(p.structuredOutput).toBe('auto');
		expect(repo.updateProvider(p.id, { structuredOutput: 'json_schema' }).structuredOutput).toBe(
			'json_schema'
		);
		const j = repo.createJudge({ label: 'SOJ', providerId: p.id, model: 'm' });
		expect(repo.getJudge(j.id)!.structuredOutput).toBe('json_schema');
		expect(repo.toPublicProvider(repo.getProvider(p.id)!).structuredOutput).toBe('json_schema');
	});
});

describe('migration v9 → v10 (.docx files, retained sources, content hash)', () => {
	it('backfills kind/pageBasis, content hashes and grade document hashes (nothing goes stale)', () => {
		closeDb();
		const dir10 = mkdtempSync(join(tmpdir(), 'evalbot-mig10-'));
		process.env.EVALBOT_DATA_DIR = dir10;
		try {
			const old = new DatabaseSync(join(dir10, 'evalbot.db'));
			old.exec('PRAGMA foreign_keys = ON');
			migrate(old, 9);
			const t = '2026-01-01T00:00:00.000Z';
			old.exec(`
			INSERT INTO providers (id,label,kind,exposed_models,created_at) VALUES ('p','A','anthropic','["m"]','${t}');
			INSERT INTO judges (id,label,provider_id,model,enabled,temperature,created_at) VALUES ('j','J','p','m',1,0,'${t}');
			INSERT INTO rubrics (id,name,created_at,updated_at) VALUES ('r','R','${t}','${t}');
			INSERT INTO criteria (id,rubric_id,title,updated_at) VALUES ('c','r','C','${t}');
			INSERT INTO documents (id,rubric_id,filename,source,size_bytes,page_count,sha256,status,error,uploaded_at)
			  VALUES ('d1','r','bundle','zip',9,2,'zipsha','ready',NULL,'${t}'),
			         ('d2','r','empty','zip',1,0,'x','error','corrupt','${t}');
			INSERT INTO document_files (id,document_id,filename,archive_path,ord,size_bytes,page_count,sha256,status,error,storage_path)
			  VALUES ('f2','d1','b.pdf','b.pdf',1,1,1,'shaB','ready',NULL,'uploads/d1/f2.pdf'),
			         ('f1','d1','a.pdf','a.pdf',0,1,1,'shaA','ready',NULL,'uploads/d1/f1.pdf');
			INSERT INTO grades (id,rubric_id,document_id,criterion_id,judge_id,criterion_hash,judge_hash,rubric_version,status,measure_results,created_at,updated_at)
			  VALUES ('g','r','d1','c','j','h','jh',1,'done','[]','${t}','${t}');
			`);
			old.close();

			const d = db();
			expect(
				Number((d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
			).toBe(MIGRATIONS.length);
			const doc = repo.getDocument('d1')!;
			const expected = documentContentHash(['shaA', 'shaB']);
			expect(doc.contentHash).toBe(expected);
			expect(doc.hasSource).toBe(false);
			expect(doc.files.map((f) => [f.id, f.kind, f.pageBasis])).toEqual([
				['f1', 'pdf', 'pdf'],
				['f2', 'pdf', 'pdf']
			]);
			expect(repo.getDocument('d2')!.contentHash).toBe(documentContentHash([]));
			expect(repo.listGrades('r')[0].documentHash).toBe(expected);
			expect(d.prepare("SELECT source_path FROM documents WHERE id = 'd1'").get()).toEqual(
				expect.objectContaining({ source_path: null })
			);
			// the backfilled hash is the one the repo computes, so grades stay fresh
			expect(repo.refreshContentHash('d1')).toBe(expected);
			expect(d.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
		} finally {
			closeDb();
			rmSync(dir10, { recursive: true, force: true });
		}
	});
});

describe('migration v10 → v11 (durable queue)', () => {
	it('adds queue_items/queue_state and settles grades left queued/running (legacy rule)', () => {
		const d = new DatabaseSync(':memory:');
		d.exec('PRAGMA foreign_keys = ON');
		migrate(d, 10);
		const t = '2026-01-01T00:00:00.000Z';
		d.exec(`
		INSERT INTO providers (id,label,kind,exposed_models,created_at) VALUES ('p','A','anthropic','["m"]','${t}');
		INSERT INTO judges (id,label,provider_id,model,enabled,temperature,created_at) VALUES ('j','J','p','m',1,0,'${t}');
		INSERT INTO rubrics (id,name,created_at,updated_at) VALUES ('r','R','${t}','${t}');
		INSERT INTO criteria (id,rubric_id,title,updated_at) VALUES ('c1','r','C1','${t}'), ('c2','r','C2','${t}'),
			('c3','r','C3','${t}'), ('c4','r','C4','${t}'), ('c5','r','C5','${t}');
		INSERT INTO documents (id,rubric_id,filename,size_bytes,page_count,sha256,status,uploaded_at)
			VALUES ('d','r','a.pdf',1,1,'s','ready','${t}');
		INSERT INTO grades (id,rubric_id,document_id,criterion_id,judge_id,criterion_hash,rubric_version,status,measure_results,score,error,created_at,updated_at) VALUES
			('g1','r','d','c1','j','h',1,'queued','[]',2,NULL,'${t}','${t}'),
			('g2','r','d','c2','j','h',1,'running','[{"measureId":"m","value":1}]',NULL,NULL,'${t}','${t}'),
			('g3','r','d','c3','j','h',1,'running','[]',NULL,NULL,'${t}','${t}'),
			('g4','r','d','c4','j','h',1,'queued','[]',NULL,NULL,'${t}','${t}'),
			('g5','r','d','c5','j','h',1,'error','[]',NULL,'boom','${t}','${t}');
		`);
		migrate(d, 11);
		expect(
			Number((d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
		).toBe(11);
		const rows = d.prepare('SELECT id, status, error FROM grades ORDER BY id').all();
		expect(rows.map((r) => ({ ...r }))).toEqual([
			{ id: 'g1', status: 'done', error: null },
			{ id: 'g2', status: 'done', error: null },
			{ id: 'g3', status: 'error', error: 'Interrupted (server restarted)' },
			{ id: 'g4', status: 'error', error: 'Interrupted (server restarted)' },
			{ id: 'g5', status: 'error', error: 'boom' }
		]);
		expect({ ...d.prepare('SELECT * FROM queue_state').get() }).toEqual({
			id: 1,
			paused: 0,
			next_seq: 1
		});
		expect(d.prepare('SELECT COUNT(*) AS n FROM queue_items').get()).toEqual(
			expect.objectContaining({ n: 0 })
		);
		// grade items need a document and judge; rows cascade with their criterion
		expect(() =>
			d.exec(`INSERT INTO queue_items (key,kind,seq,rubric_id,criterion_id,enqueued_at)
				VALUES ('k','grade',1,'r','c1','${t}')`)
		).toThrow();
		d.exec(`INSERT INTO queue_items (key,kind,seq,rubric_id,document_id,criterion_id,judge_id,enqueued_at)
			VALUES ('k','grade',1,'r','d','c1','j','${t}'), ('compile:c2','compile',2,'r',NULL,'c2',NULL,'${t}')`);
		d.exec(`DELETE FROM criteria WHERE id = 'c1'`);
		expect(
			d
				.prepare('SELECT key FROM queue_items')
				.all()
				.map((r) => r.key)
		).toEqual(['compile:c2']);
		expect(d.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
		d.close();
	});
});

describe('migration v11 → v12 (document integrity)', () => {
	it('adds findings/scans/screening state, keeps queue items and allows screen items', () => {
		const d = new DatabaseSync(':memory:');
		d.exec('PRAGMA foreign_keys = ON');
		migrate(d, 11);
		const t = '2026-01-01T00:00:00.000Z';
		d.exec(`
		INSERT INTO providers (id,label,kind,exposed_models,created_at) VALUES ('p','A','anthropic','["m"]','${t}');
		INSERT INTO judges (id,label,provider_id,model,enabled,temperature,created_at) VALUES ('j','J','p','m',1,0,'${t}');
		INSERT INTO rubrics (id,name,created_at,updated_at) VALUES ('r','R','${t}','${t}');
		INSERT INTO criteria (id,rubric_id,title,updated_at) VALUES ('c1','r','C1','${t}'), ('c2','r','C2','${t}');
		INSERT INTO documents (id,rubric_id,filename,size_bytes,page_count,sha256,status,uploaded_at,content_hash)
			VALUES ('d','r','a.pdf',1,1,'s','ready','${t}','H');
		INSERT INTO document_files (id,document_id,filename,ord,size_bytes,page_count,sha256,status,storage_path)
			VALUES ('f','d','a.pdf',0,1,1,'s','ready','uploads/d/f.pdf');
		INSERT INTO grades (id,rubric_id,document_id,criterion_id,judge_id,criterion_hash,rubric_version,status,score,created_at,updated_at,document_hash)
			VALUES ('g','r','d','c1','j','h',1,'done',2,'${t}','${t}','H');
		INSERT INTO queue_items (key,kind,seq,status,rubric_id,document_id,criterion_id,judge_id,enqueued_at,interruptions,options)
			VALUES ('grade:d:c1:j','grade',3,'running','r','d','c1','j','${t}',1,'{"onlyStale":true}'),
			       ('compile:c2','compile',4,'queued','r',NULL,'c2',NULL,'${t}',0,'{"batch":"b","concurrency":2}');
		`);
		migrate(d, 12);
		expect(
			Number((d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
		).toBe(12);
		// queue items survive unchanged
		expect(
			d
				.prepare(
					'SELECT key, kind, seq, status, interruptions, options FROM queue_items ORDER BY seq'
				)
				.all()
				.map((r) => ({ ...r }))
		).toEqual([
			{
				key: 'grade:d:c1:j',
				kind: 'grade',
				seq: 3,
				status: 'running',
				interruptions: 1,
				options: '{"onlyStale":true}'
			},
			{
				key: 'compile:c2',
				kind: 'compile',
				seq: 4,
				status: 'queued',
				interruptions: 0,
				options: '{"batch":"b","concurrency":2}'
			}
		]);
		// existing documents: unscanned, no screening, content hash and grades untouched
		expect({
			...d
				.prepare(
					'SELECT content_hash, screening_status, screening_at, screening_error, screening_hash FROM documents'
				)
				.get()
		}).toEqual({
			content_hash: 'H',
			screening_status: 'none',
			screening_at: null,
			screening_error: null,
			screening_hash: null
		});
		expect(d.prepare('SELECT COUNT(*) AS n FROM file_scans').get()).toEqual({ n: 0 });
		expect(d.prepare('SELECT document_hash FROM grades').get()).toEqual({ document_hash: 'H' });
		// screen items need a document; no criterion
		d.exec(`INSERT INTO queue_items (key,kind,seq,rubric_id,document_id,enqueued_at)
			VALUES ('screen:d','screen',5,'r','d','${t}')`);
		expect(() =>
			d.exec(
				`INSERT INTO queue_items (key,kind,seq,rubric_id,enqueued_at) VALUES ('screen:x','screen',6,'r','${t}')`
			)
		).toThrow();
		expect(() =>
			d.exec(`INSERT INTO queue_items (key,kind,seq,rubric_id,document_id,judge_id,enqueued_at)
				VALUES ('grade:x','grade',7,'r','d','j','${t}')`)
		).toThrow();
		d.exec(`
		INSERT INTO document_findings (id,document_id,file_id,source,page,kind,severity,excerpt,detail,hidden,created_at)
			VALUES ('x1','d','f','scan',1,'pdf-tiny-text','warning','e','t',1,'${t}');
		INSERT INTO file_scans (file_id,document_id,scanner_version,scanned_at,hidden_chars,pages)
			VALUES ('f','d','v','${t}',3,'[]');
		`);
		expect(() =>
			d.exec(`INSERT INTO document_findings (id,document_id,source,kind,severity,created_at)
				VALUES ('x2','d','other','k','high','${t}')`)
		).toThrow();
		// findings, scans and screen items go with their file / document
		d.exec(`DELETE FROM document_files WHERE id = 'f'`);
		expect(d.prepare('SELECT COUNT(*) AS n FROM document_findings').get()).toEqual({ n: 0 });
		expect(d.prepare('SELECT COUNT(*) AS n FROM file_scans').get()).toEqual({ n: 0 });
		d.exec(`DELETE FROM documents WHERE id = 'd'`);
		expect(
			d
				.prepare('SELECT key FROM queue_items')
				.all()
				.map((r) => r.key)
		).toEqual(['compile:c2']);
		expect(d.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
		d.close();
	});
});
