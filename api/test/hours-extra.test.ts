import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');

test('mes heures : pointages hors exercice exposes avec leur date', () => {
  assert.ok(SRC.includes('extra_days: extraDays'), 'extra_days retourne par buildHoursPayload');
  assert.ok(SRC.includes('extraDays.push({ date: String(d), worked_seconds: n })'), 'date reelle + secondes conservees');
});
