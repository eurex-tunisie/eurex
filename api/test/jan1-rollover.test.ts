// Cron du 1er janvier (00:15 UTC) : passage automatique au nouvel exercice.
// Bug corrige le 2026-12-21 : le handler `scheduled` portait un
// `if (backend === 'supabase') return` qui IGNORAIT ce cron en mode Supabase
// (backend actif de production) — seul le rattrapage paresseux
// (ensureCurrentExercice au premier chargement) ouvrait l'exercice, la
// premiere personne qui ouvrait l'app le 1er janvier payant la latence.
// Correction : le cron tourne sur la base active via applyBackend (le meme
// choix de moteur que fetch), avec liberation de la connexion PG en sortie.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');

function scheduledBlock(): string {
  const i = SRC.indexOf('async scheduled(');
  assert.ok(i > 0, 'handler scheduled trouve');
  // fin du handler : la fermeture de l'export par defaut (niveau racine)
  const end = SRC.indexOf('\n};', i);
  return SRC.slice(i, end > i ? end : i + 5000);
}

test("le cron du 1er janvier n'est plus ignore en mode supabase", () => {
  assert.ok(!SRC.includes('ignore (backend supabase)'), "ancien return d'ignore absent");
  const b = scheduledBlock();
  assert.match(b, /event\.cron === '15 0 1 1 \*'/, 'branche du 1er janvier presente');
  // sans les commentaires (le commentaire du fix cite l'ancien code) : aucune
  // branche de code ne doit plus court-circuiter ce cron selon le mode
  const code = b.split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  assert.ok(!code.includes("backend === 'supabase'"), 'aucun test de mode qui court-circuite le cron');
});

test('le rollover tourne sur la base active (applyBackend) et libere la connexion', () => {
  const b = scheduledBlock();
  // env.DB du handler scheduled est le binding D1 brut : il faut appliquer le
  // meme choix de moteur que fetch, sinon en mode supabase le passage ecrirait
  // dans la mauvaise base (D1 secondaire, ecrasee par la resync nocturne).
  assert.match(b, /const state = await backendState\(env\)/, 'etat backend lu');
  assert.match(b, /const active = applyBackend\(env, state\.mode, state\.dual\)/, 'moteur actif applique');
  assert.match(b, /rolloverAllOrganizations\(active\)/, 'rollover sur la base active');
  assert.match(b, /releaseSupabaseConn\(active\)/, 'connexion PG rendue en sortie (finally)');
  // la double ecriture est couverte : en mode d1+dual, le secondaire recoit
  // aussi le passage (l'ancien chemin contournait DualDb = divergence silencieuse)
  assert.match(b, /try \{[\s\S]*rolloverAllOrganizations\(active\);[\s\S]*\} finally \{[\s\S]*releaseSupabaseConn\(active\);[\s\S]*\}/, 'finally autour du rollover');
});

test('lordre des crons est preserve : keep-alive et resync sortent avant', () => {
  const b = scheduledBlock();
  const iKeep = b.indexOf("'11 0,6,12,17 * * *'");
  const iResync = b.indexOf("'5 0 * * *'");
  const iJan = b.indexOf("'15 0 1 1 *'");
  assert.ok(iKeep > 0 && iResync > iKeep, 'keep-alive avant resync');
  assert.ok(iJan > iResync, 'rollover en dernier (les autres sortent par return)');
});

test('le filet ensureCurrentExercice reste en place si le cron echoue', () => {
  // Rattrapage paresseux idempotent au chargement du dashboard : conserve.
  assert.ok(SRC.includes('await ensureCurrentExercice(env, user.organization_id);'), 'appel au chargement des clients');
  assert.match(SRC, /rolloverExercices\(env, \{ orgId, source: 'lazy' \}\)/, 'rattrapage lazy');
  assert.match(SRC, /Number\(st\?\.last_rollover_year \|\| 0\) >= y/, 'garde-fou idempotent');
});

test('le passage couvre bien cloture n-1 + ouverture + garde annuelle', () => {
  const i = SRC.indexOf('async function rolloverExercices');
  assert.ok(i > 0, 'rolloverExercices trouve');
  const b = SRC.slice(i, i + 4500);
  // 1. cloture forcee du dossier encore ouvert (n-1)
  assert.match(b, /UPDATE org_dossiers SET status = 'cloture'/, 'cloture n-1');
  assert.match(b, /Passage automatique à l'exercice/, 'trace audit');
  // 2. ouverture de l'exercice cible avec les modeles de taches
  assert.match(b, /createDossierWithTasks\(env, \{ orgId: opts\.orgId, clientId: c\.id, exercice: y, compId/, 'ouverture avec modeles');
  assert.match(b, /ensureAlertPack\(env\.DB, opts\.orgId, dossierId\)/, 'pack d alertes recopie');
  // 3. une execution par annee civile
  assert.match(b, /UPDATE organizations SET last_rollover_year = \? WHERE id = \?/, 'marqueur annuel');
  // parcours toutes les organisations
  assert.match(SRC, /SELECT id FROM organizations/, 'boucle sur toutes les orgs');
});

test('wrangler.jsonc declare bien le cron du 1er janvier', () => {
  const cfg = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  assert.ok(cfg.includes('"15 0 1 1 *"'), 'cron 1er janvier 00:15 UTC presente');
  assert.ok(cfg.includes('"5 0 * * *"'), 'cron resync quotidien present');
  assert.ok(cfg.includes('"11 0,6,12,17 * * *"'), 'cron keep-alive present');
});
