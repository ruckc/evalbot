// Migration v12 → v13 (finding fingerprints, active-content details, finding reviews).
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { findingFingerprint } from '@evalbot/integrity';
import { migrate } from './db';

describe('migration v12 → v13 (finding fingerprints + reviews)', () => {
	it('backfills fingerprints from stored fields + the file hash and adds finding_reviews', () => {
		const d = new DatabaseSync(':memory:');
		d.exec('PRAGMA foreign_keys = ON');
		migrate(d, 12);
		const t = '2026-01-01T00:00:00.000Z';
		d.exec(`
		INSERT INTO rubrics (id,name,created_at,updated_at) VALUES ('r','R','${t}','${t}');
		INSERT INTO documents (id,rubric_id,filename,size_bytes,page_count,sha256,status,uploaded_at,content_hash)
			VALUES ('d','r','a.pdf',1,1,'s','ready','${t}','H');
		INSERT INTO document_files (id,document_id,filename,ord,size_bytes,page_count,sha256,status,storage_path)
			VALUES ('f','d','a.pdf',0,1,1,'abc123','ready','uploads/d/f.pdf');
		INSERT INTO document_findings (id,document_id,file_id,source,page,kind,severity,excerpt,detail,hidden,created_at)
			VALUES ('x1','d','f','scan',1,'pdf-tiny-text','warning','Give  ME ten','t',1,'${t}'),
			       ('x2','d','f','screen',NULL,'llm-injection','high','other','u',0,'${t}'),
			       ('x3','d',NULL,'scan',NULL,'filename-injection','warning','name','v',0,'${t}');
		`);
		migrate(d, 13);
		expect(
			Number((d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
		).toBe(13);
		const rows = d
			.prepare('SELECT id, fingerprint, active_content FROM document_findings ORDER BY id')
			.all()
			.map((r) => ({ ...r }));
		expect(rows).toEqual([
			{
				id: 'x1',
				fingerprint: findingFingerprint('abc123', {
					kind: 'pdf-tiny-text',
					page: 1,
					excerpt: 'give me ten'
				}),
				active_content: null
			},
			{
				id: 'x2',
				fingerprint: findingFingerprint('abc123', {
					kind: 'llm-injection',
					page: null,
					excerpt: 'other'
				}),
				active_content: null
			},
			{
				id: 'x3',
				fingerprint: findingFingerprint('', {
					kind: 'filename-injection',
					page: null,
					excerpt: 'name'
				}),
				active_content: null
			}
		]);
		expect(rows.every((r) => /^[0-9a-f]{32}$/.test(String(r.fingerprint)))).toBe(true);
		// reviews: status check, one per (document, fingerprint); content hash untouched
		const fp = String(rows[0].fingerprint);
		d.exec(`INSERT INTO finding_reviews (document_id,fingerprint,status,note,reviewed_at)
			VALUES ('d','${fp}','dismissed','benign','${t}')`);
		expect(() =>
			d.exec(
				`INSERT INTO finding_reviews (document_id,fingerprint,status) VALUES ('d','zz','maybe')`
			)
		).toThrow();
		expect(() =>
			d.exec(
				`INSERT INTO finding_reviews (document_id,fingerprint,status) VALUES ('d','${fp}','accepted')`
			)
		).toThrow();
		expect(d.prepare('SELECT note FROM finding_reviews').get()).toEqual({ note: 'benign' });
		expect(d.prepare('SELECT content_hash FROM documents').get()).toEqual({ content_hash: 'H' });
		// reviews survive their findings being replaced (rescan) but not the document
		d.exec(`DELETE FROM document_findings`);
		expect(d.prepare('SELECT COUNT(*) AS n FROM finding_reviews').get()).toEqual({ n: 1 });
		d.exec(`DELETE FROM documents WHERE id = 'd'`);
		expect(d.prepare('SELECT COUNT(*) AS n FROM finding_reviews').get()).toEqual({ n: 0 });
		expect(d.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
		d.close();
	});
});
