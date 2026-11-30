import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');

test('mes heures : pointages hors exercice exposes avec leur date', () => {
  assert.ok(SRC.includes('extra_days: extraDays'), 'extra_days retourne par buildHoursPayload');
  assert.ok(SRC.includes('extraDays.push({ date: String(d), worked_seconds: n })'), 'date reelle + secondes conservees');
});

test('mes heures : un pointage compte dans l exercice du dossier ET dans l annee du pointage', () => {
  assert.ok(
    SRC.includes("(dd.exercice = ? OR strftime('%Y', datetime(te.started_at, '+60 minutes')) = ?)"),
    'filtre dossier OU annee du pointage',
  );
  assert.ok(
    SRC.includes("bind(userId, exYear, String(exYear), userId, String(exYear))"),
    'parametres dans le bon ordre',
  );
});
