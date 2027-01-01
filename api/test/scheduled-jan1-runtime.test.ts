// Test d'EXECUTION (pas seulement de source) du cron du 1er janvier :
// on appelle worker.scheduled({ cron: '15 0 1 1 *' }) avec une fausse base
// et on verifie que le passage d'exercice s'execute reellement.
//
// Le regressif vise le bug corrige le 2026-12-21 : le handler portait
// `if (backend === 'supabase') return` — or la prod tourne en mode supabase
// (KV __backend/mode = 'supabase') : le cron de 01:15 UTC etait IGNORE et
// seul le rattrapage au premier chargement ouvrait l'exercice. Ici la KV
// renvoie 'supabase' : l'ancien code sortirait sans une seule requete, le
// code corrigo execute le rollover (applyBackend sans HYPERDRIVE/SUPABASE_DB_URL
// retourne l'environnement tel quel — pas de vraie connexion).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.ts';

type Call = { sql: string; binds: any[] };

function fakeDb(calls: Call[]) {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
  const route = (sql: string): { results?: any[]; result?: any } => {
    const s = norm(sql);
    // organisations a traiter
    if (s === 'SELECT id FROM organizations') return { results: [{ id: 'org_t1' }] };
    // un seul client, deja porte par un comptable
    if (s.startsWith('SELECT c.id, c.name, c.assigned_comptable_id FROM org_clients c')) {
      return { results: [{ id: 'c1', name: 'Client Test', assigned_comptable_id: 'u_comp' }] };
    }
    // dernier dossier ouvert : exercice N-1
    if (s.startsWith("SELECT id, exercice FROM org_dossiers WHERE client_id = ? AND status != 'cloture'")) {
      return { result: { id: 'd2025', exercice: 2025 } };
    }
    // un modele mensuel avec document : 12 taches + 12 documents attendus
    if (s.startsWith('SELECT * FROM org_task_templates WHERE organization_id = ?')) {
      return { results: [{
        organization_id: 'org_t1', label: 'SAISIE Comptable et ERB', frequency: 'mensuelle',
        month: null, requires_document: 1, order_index: 1, export_scope: null,
        client_id: null, client_ids: null, assigned_comptable_id: 'u_comp',
      }] };
    }
    // tout le reste : vide (audits, alertes, progression...)
    return { results: [] };
  };
  return {
    prepare(sql: string) {
      const entry: Call = { sql, binds: [] };
      calls.push(entry);
      const stmt: any = {
        bind: (...b: any[]) => { entry.binds = b; return stmt; },
        first: async () => route(sql).result ?? null,
        all: async () => {
          const r = route(sql);
          return { results: r.results ?? [], success: true, meta: {} };
        },
        run: async () => ({ success: true, meta: {} }),
      };
      return stmt;
    },
    batch: async (stmts: any[]) => stmts.map(() => ({ success: true, meta: {} })),
  };
}

test("scheduled : le cron du 1er janvier execute le passage d'exercice en mode supabase", async () => {
  const calls: Call[] = [];
  const env: any = {
    DB: fakeDb(calls),
    // MODE SUPABASE : c'est exactement l'etat de la prod, l'etat qui faisait
    // sortir l'ancien code sans rien faire. Pas de HYPERDRIVE ni
    // SUPABASE_DB_URL : applyBackend retourne env tel quel (aucune connexion
    // reelle), mais le choix de moteur est bel et bien efectue.
    DOCS_KV: { get: async () => 'supabase' },
  };
  const pending: Promise<any>[] = [];
  const ctx: any = { waitUntil: (p: Promise<any>) => { pending.push(p); } };

  await (worker as any).scheduled({ cron: '15 0 1 1 *' }, env, ctx);
  assert.equal(pending.length, 1, 'le rollover est planifie via waitUntil');
  await Promise.all(pending); // toute exception echoue ici

  const sqls = calls.map(c => c.sql.replace(/\s+/g, ' ').trim());
  const y = new Date().getUTCFullYear();

  // 1. Le rollover a REELLEMENT tourne (l'ancien code n'aurait fait aucune requete)
  assert.ok(sqls.some(s => s === 'SELECT id FROM organizations'), 'parcours des organisations execute');

  // 2. Cloture forcee du dossier n-1
  const close = calls.find(c => c.sql.includes("UPDATE org_dossiers SET status = 'cloture'"));
  assert.ok(close, 'cloture du dossier 2025');
  assert.equal(close!.binds[1], 'd2025', 'le bon dossier est cloture');

  // 3. Ouverture de l'exercice courant (meme annee UTC que le calcul du cron)
  const open = calls.find(c => c.sql.startsWith('INSERT INTO org_dossiers'));
  assert.ok(open, 'ouverture du dossier de l exercice courant');
  assert.equal(open!.binds[2], y, 'exercice = annee en cours');

  // 4. Les modeles de taches sont recopies : 12 mensuelles (+12 documents).
  //    (chemin « ancien » possible uniquement si l'annee tunisienne a deja
  //    bascule alors que l'UTC non — fenetre d'une heure le 31 decembre)
  const tasks = calls.filter(c => c.sql.startsWith('INSERT INTO org_tasks')).length;
  assert.ok(tasks === 12 || tasks === 1, `12 taches modeles ou 1 tache ancien (recu: ${tasks})`);
  const docs = calls.filter(c => c.sql.startsWith('INSERT INTO org_expected_documents')).length;
  assert.equal(docs, tasks === 12 ? 12 : 0, 'documents attendus alignes sur les taches');

  // 5. Marqueur idempotent : last_rollover_year = annee courante
  const mark = calls.find(c => c.sql.includes('UPDATE organizations SET last_rollover_year'));
  assert.ok(mark, 'marqueur annuel ecrit');
  assert.deepEqual(mark!.binds, [y, 'org_t1']);

  // 6. Traces d'audit : cloture forcee + creation
  const audits = calls.filter(c => c.sql.includes("INSERT INTO org_audit_log") && c.sql.includes('dossier_closed') || (c.sql.includes('INSERT INTO org_audit_log') && c.sql.includes('dossier_created')));
  assert.equal(audits.length, 2, 'audit cloture + creation');
  const closedAudit = calls.find(c => c.sql.includes("'dossier_closed'"));
  assert.ok(String(closedAudit!.binds[closedAudit!.binds.length - 1]).includes('Passage automatique'), 'justification archivee');

  // 7. user_id NOT NULL sur org_audit_log (0007 D1 + schema.sql PG) : le cron
  //    n'a pas d'acteur — le sentinel 'system' doit etre lie (regressif du
  //    NOT NULL constraint failed constate en local le 2026-12-23, qui aurait
  //    fait echouer TOUTES les orgs en prod le 1er janvier — le catch par org
  //    de rolloverAllOrganizations rendait l'echec silencieux).
  const createdAudit = calls.find(c => c.sql.includes("'dossier_created'"));
  assert.ok(createdAudit, 'audit dossier_created ecrit');
  assert.ok(closedAudit!.binds[2], 'dossier_closed : user_id lie (jamais NULL)');
  assert.ok(createdAudit!.binds[2], 'dossier_created : user_id lie (jamais NULL)');
});

// Regressif du 01/01/2027 : deux requetes du meme dashboard lancent le
// rattrapage paresseux en parallele — l une perd la course et recoit une
// erreur PostgreSQL « duplicate key value violates unique constraint » (jamais
// le mot « UNIQUE » en majuscules, contrairement a D1/SQLite). L ancien
// garde-fou sensible a la casse rejetait l erreur, ABANDONNAIT le passage au
// milieu du parcours des clients et ne posait jamais last_rollover_year :
// chaque chargement suivant relancait un passage complet (~30 s), d ou le
// dashboard bloque en squelettes. Le garde-fou doit absorber l erreur PG et
// terminer le passage (marqueur annuel ecrit).
test("concurrence : duplicate key PostgreSQL (sans 'UNIQUE') n abandonne pas le passage", async () => {
  const calls: Call[] = [];
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
  const route = (sql: string): { results?: any[]; result?: any } => {
    const s = norm(sql);
    if (s === 'SELECT id FROM organizations') return { results: [{ id: 'org_t1' }] };
    if (s.startsWith('SELECT c.id, c.name, c.assigned_comptable_id FROM org_clients c')) {
      return { results: [{ id: 'c1', name: 'Client Test', assigned_comptable_id: 'u_comp' }] };
    }
    if (s.startsWith("SELECT id, exercice FROM org_dossiers WHERE client_id = ? AND status != 'cloture'")) {
      return { result: { id: 'd2025', exercice: 2025 } };
    }
    if (s.startsWith('SELECT * FROM org_task_templates WHERE organization_id = ?')) {
      return { results: [{
        organization_id: 'org_t1', label: 'SAISIE Comptable et ERB', frequency: 'mensuelle',
        month: null, requires_document: 0, order_index: 1, export_scope: null,
        client_id: null, client_ids: null, assigned_comptable_id: 'u_comp',
      }] };
    }
    return { results: [] };
  };
  const db = {
    prepare(sql: string) {
      const entry: Call = { sql, binds: [] };
      calls.push(entry);
      const stmt: any = {
        bind: (...b: any[]) => { entry.binds = b; return stmt; },
        first: async () => route(sql).result ?? null,
        all: async () => {
          const r = route(sql);
          return { results: r.results ?? [], success: true, meta: {} };
        },
        run: async () => {
          // L INSERT du dossier perd la course : message tel que PostgreSQL
          // le renvoie en prod (cf. wrangler tail du 01/01/2027).
          if (norm(sql).startsWith('INSERT INTO org_dossiers')) {
            throw new Error('duplicate key value violates unique constraint "org_dossiers_client_id_exercice_key"');
          }
          return { success: true, meta: {} };
        },
      };
      return stmt;
    },
    batch: async (stmts: any[]) => stmts.map(() => ({ success: true, meta: {} })),
  };
  const env: any = {
    DB: db,
    DOCS_KV: { get: async () => 'supabase' },
  };
  const pending: Promise<any>[] = [];
  const ctx: any = { waitUntil: (p: Promise<any>) => { pending.push(p); } };

  await (worker as any).scheduled({ cron: '15 0 1 1 *' }, env, ctx);
  assert.equal(pending.length, 1, 'le rollover est planifie via waitUntil');
  await Promise.all(pending); // echouerait si l erreur PG etait rejetee

  // Le passage va jusqu au bout : cloture du n-1 + marqueur annuel ecrit,
  // malgre l echec de creation du dossier.
  const close = calls.find(c => c.sql.includes("UPDATE org_dossiers SET status = 'cloture'"));
  assert.ok(close, 'cloture du dossier n-1 effectuee malgre la course');
  const mark = calls.find(c => c.sql.includes('UPDATE organizations SET last_rollover_year'));
  assert.ok(mark, 'last_rollover_year ecrit : le prochain chargement ne relancera pas le passage');
});
