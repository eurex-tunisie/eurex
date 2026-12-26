// La chaîne de migrations D1 doit s'appliquer sur une base NEUVE
// (wrangler d1 migrations apply, 0001 -> 0054). Trois fichiers cassaient
// sur base fraîche — réparés le 2026-12-21 (cf. api/supabase/README.md §5) :
//   - 0023 insérait role_label AVANT le 0024 qui crée la colonne ;
//   - 0036 indexait org_tasks.created_at jamais créée par la chaîne ;
//   - 0039 (seed prod) faisait échouer les FK sur base vide, en compound
//     SELECT de 9 termes (le SQLite embarqué refuse > ~5-7 termes :
//     borne localement : 4 termes OK, 8 termes KO).
// Prod n'est pas concernée : d1_migrations s'arrête à 0023, 0024+ ont été
// appliqués en direct et ne sont jamais rejoués.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const mig = (f: string) => readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8');

test('0023 : plus d INSERT role_label (deplace dans 0024 apres l ALTER)', () => {
  const m23 = mig('0023_checklist_excel_verif.sql');
  assert.ok(!m23.includes('INSERT INTO org_users'), "0023 n'insere plus d'utilisateur");
  const m24 = mig('0024_traceage_role_label.sql');
  const iAlter = m24.indexOf('ALTER TABLE org_users ADD COLUMN role_label');
  const iInsert = m24.indexOf('INSERT INTO org_users');
  assert.ok(iAlter >= 0, 'ALTER role_label present dans 0024');
  assert.ok(iInsert > iAlter, "l'INSERT d'Abla est APRES l'ALTER");
});

test('0036 : org_tasks.created_at creee avant son index', () => {
  const m36 = mig('0036_index_tasks_created.sql');
  const iAlter = m36.indexOf('ALTER TABLE org_tasks ADD COLUMN created_at');
  const iIndex = m36.indexOf('idx_org_tasks_created');
  assert.ok(iAlter >= 0, 'ALTER created_at present');
  assert.ok(iAlter < iIndex, 'ALTER avant CREATE INDEX');
  assert.ok(m36.includes('UPDATE org_tasks SET created_at'), 'backfill des lignes existantes');
});

test('0039 : seed conditionne a la tache mere, 9 statements, zero compound SELECT', () => {
  const m39 = mig('0039_seed_docs_aa_october.sql');
  assert.ok(!m39.includes('UNION ALL'), 'pas de compound SELECT (limite ~5 termes)');
  assert.ok(m39.includes('WHERE EXISTS (SELECT 1 FROM org_tasks'), 'garde : la tache mere existe');
  assert.ok(m39.includes('NOT EXISTS (SELECT 1 FROM org_expected_documents'), 'idempotent');
  assert.equal((m39.match(/INSERT INTO org_expected_documents/g) || []).length, 9, '9 INSERT separes (un par document)');
});

test('aucune migration ne porte de compound SELECT (limite ~5-7 termes)', () => {
  // Le SQLite embarque en local refuse les compound SELECT au-dela de ~5-7
  // termes (mesure le 2026-12-21 sur 0039 : 4 termes OK, 8 termes KO).
  // 0039 (9 termes UNION ALL) a casse la chaine sur base neuve — repare en
  // 9 statements separes. Aucune migration du dossier n'en porte plus.
  const dir = new URL('../migrations/', import.meta.url);
  const files = readdirSync(dir).filter(f => f.endsWith('.sql'));
  const bad = files.filter(f => mig(f).includes('UNION ALL'));
  assert.deepEqual(bad, [], `compound SELECT trouve(s): ${bad.join(', ')}`);
  assert.ok(files.length >= 52, `chaine complete (lu: ${files.length})`);
});
