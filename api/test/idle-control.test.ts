// Contrôle d'inactivité (productivité) : pendant qu un chrono tourne, le front
// signale les secondes sans sourie ni clavier ; elles sont stockees sur
// org_time_entries.idle_seconds (migration 0054) et decrementent la
// productivite de « Mes heures » = (realise - inactif) / norme.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
const D1 = readFileSync(new URL('../migrations/0054_time_entry_idle.sql', import.meta.url), 'utf8');
const PG = readFileSync(new URL('../supabase/migration-0054-time-entry-idle.sql', import.meta.url), 'utf8');
const SCHEMA = readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8');

test('0054 (D1) : ALTER TABLE org_time_entries ADD COLUMN idle_seconds en syntaxe SQLite', () => {
  assert.match(D1, /ALTER\s+TABLE\s+org_time_entries\s+ADD\s+COLUMN\s+idle_seconds/i);
  // SQLite n accepte pas IF NOT EXISTS : l idempotence est sur le miroir PG.
  assert.doesNotMatch(D1, /IF NOT EXISTS/i);
});

test('0054 (PG) : miroir idempotent ADD COLUMN IF NOT EXISTS', () => {
  assert.match(PG, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+idle_seconds/i);
});

test('schema.sql (PG) : colonne idle_seconds sur org_time_entries', () => {
  const block = SCHEMA.slice(SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS org_time_entries'));
  assert.match(block, /idle_seconds\s+BIGINT\s+DEFAULT\s+0/);
  // ...et pas sur org_internal_time_entries (le temps interne = presence)
  const internal = SCHEMA.slice(SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS org_internal_time_entries'));
  assert.ok(!/idle_seconds/.test(internal), 'pas de idle sur le temps interne');
});

test('endpoint POST /api/org/timer/idle : chrono actif de l utilisateur uniquement', () => {
  const start = SRC.indexOf("path === '/api/org/timer/idle'");
  assert.ok(start > -1, 'endpoint /api/org/timer/idle absent');
  const block = SRC.slice(start, start + 1800);
  assert.match(block, /verifyOrgToken/);
  // cible : UNIQUEMENT un chrono actif de l utilisateur connecte
  assert.match(block, /FROM org_time_entries WHERE user_id = \? AND stopped_at IS NULL/);
  // bornage : 1..7200 s par rapport
  assert.match(block, /secs < 1 \|\| secs > 7200/);
  // plafond : inactivite <= temps ecoule du chrono
  assert.match(block, /Math\.min\(secs, elapsed\)/);
  assert.match(block, /UPDATE org_time_entries SET idle_seconds = COALESCE\(idle_seconds,0\) \+ \?/);
});

test('buildHoursPayload : chaque jour/mois porte idle_seconds', () => {
  // agregats des requetes jour (vue exercice + vue courante)
  const aggregates = SRC.match(/COALESCE\(SUM\(idle\),0\) AS idle/g) || [];
  assert.ok(aggregates.length >= 2, `aggregats idle attendus (2), trouves: ${aggregates.length}`);
  // chrono en cours : son inactivite rejoint le jour courant
  assert.match(SRC, /SELECT started_at, COALESCE\(idle_seconds,0\) AS idle_seconds FROM org_time_entries WHERE user_id = \? AND stopped_at IS NULL/);
  // mkDay : idle borne par le realise du jour
  assert.match(SRC, /idle_seconds: Math\.min\(idle, worked\)/);
  // vue annee : somme des inactivites par mois
  assert.match(SRC, /ia \+= row\.idle_seconds/);
  assert.match(SRC, /idle_seconds: ia/);
});
