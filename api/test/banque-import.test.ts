import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareBanqueRows } from '../src/index.ts';

// Import Banque (BQ BH / BQ BTE) : validation des lignes d'un XLSX de relevé
// bancaire avant insertion dans `ecritures`. Garde-fou du rapprochement :
// un relevé déséquilibré (Débit ≠ Crédit) ne doit JAMAIS être importé, et
// aucune ligne invalide ne doit passer en silence.

test('banque : lignes valides jj/mm/aaaa -> normalisation aaaa-mm-jj, totaux justes', () => {
  const r = prepareBanqueRows([
    { date_operation: '02/01/2026', numero_doc: '1-1', libelle: 'REG PAR PREL / BH LEASING', compte: '401192', sens: 'D', montant: 1791.599 },
    { date_operation: '02/01/2026', numero_doc: '1-1', libelle: 'REG PAR PREL / BH LEASING', compte: '532300', sens: 'C', montant: 1791.599 },
  ]);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.prepared.length, 2);
  assert.equal(r.prepared[0].dateOp, '2026-01-02');
  assert.equal(r.prepared[0].compte, '401192');
  assert.equal(r.prepared[0].numeroDoc, '1-1');
  assert.equal(r.totalDebit, 1791.599);
  assert.equal(r.totalCredit, 1791.599);
});

test('banque : date aaaa-mm-jj conservee telle quelle', () => {
  const r = prepareBanqueRows([
    { date_operation: '2026-03-15', libelle: 'A', compte: '532300', sens: 'D', montant: 5 },
    { date_operation: '2026-03-15', libelle: 'A', compte: '411004', sens: 'C', montant: 5 },
  ]);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.prepared[0].dateOp, '2026-03-15');
});

test('banque : desequilibre Debit/Credit rejete avec ecart', () => {
  const r = prepareBanqueRows([
    { date_operation: '02/01/2026', libelle: 'X', compte: '532300', sens: 'D', montant: 100 },
    { date_operation: '02/01/2026', libelle: 'X', compte: '411004', sens: 'C', montant: 90 },
  ]);
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.match(r.error, /non equilibres/);
  assert.match(r.error, /10\.000/); // ecart affiche a 3 decimales
});

test('banque : montant en chaîne "1 791,599" accepte (espace + virgule)', () => {
  const r = prepareBanqueRows([
    { date_operation: '02/01/2026', libelle: 'A', compte: '532300', sens: 'D', montant: '1 791,599' },
    { date_operation: '02/01/2026', libelle: 'A', compte: '401192', sens: 'C', montant: '1791.599' },
  ]);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.prepared[0].montant, 1791.599);
});

test('banque : date invalide rejetee avec numero de ligne', () => {
  const r = prepareBanqueRows([
    { date_operation: '02/01/2026', libelle: 'A', compte: '532300', sens: 'D', montant: 10 },
    { date_operation: 'pas-une-date', libelle: 'B', compte: '532300', sens: 'C', montant: 10 },
  ]);
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.match(r.error, /ligne 2/);
  assert.match(r.error, /date invalide/);
});

test('banque : sens autre que D/C rejete', () => {
  const r = prepareBanqueRows([
    { date_operation: '02/01/2026', libelle: 'A', compte: '532300', sens: 'X', montant: 10 },
    { date_operation: '02/01/2026', libelle: 'A', compte: '532300', sens: 'C', montant: 10 },
  ]);
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.match(r.error, /sens D ou C/);
});

test('banque : montant nul, negatif ou non numerique rejete', () => {
  for (const montant of [0, -5, 'abc']) {
    const r = prepareBanqueRows([
      { date_operation: '02/01/2026', libelle: 'A', compte: '532300', sens: 'D', montant },
      { date_operation: '02/01/2026', libelle: 'A', compte: '532300', sens: 'C', montant: 10 },
    ]);
    assert.equal(r.ok, false, `montant ${montant} aurait du etre rejete`);
    if (!r.ok) assert.match(r.error, /montant invalide/);
  }
});

test('banque : compte invalide ou libelle vide rejete', () => {
  const rc = prepareBanqueRows([
    { date_operation: '02/01/2026', libelle: 'A', compte: '??', sens: 'D', montant: 10 },
    { date_operation: '02/01/2026', libelle: 'A', compte: '532300', sens: 'C', montant: 10 },
  ]);
  assert.equal(rc.ok, false);
  if (!rc.ok) assert.match(rc.error, /compte invalide/);

  const rl = prepareBanqueRows([
    { date_operation: '02/01/2026', libelle: '   ', compte: '532300', sens: 'D', montant: 10 },
    { date_operation: '02/01/2026', libelle: 'A', compte: '532300', sens: 'C', montant: 10 },
  ]);
  assert.equal(rl.ok, false);
  if (!rl.ok) assert.match(rl.error, /libelle vide/);
});

test('banque : tableau vide ou absent rejete', () => {
  assert.equal(prepareBanqueRows([]).ok, false);
  assert.equal(prepareBanqueRows(undefined as any).ok, false);
});

test('banque : totaux arrondis a 3 decimales (somme de 3 lignes 0.1)', () => {
  const r = prepareBanqueRows([
    { date_operation: '02/01/2026', libelle: 'A', compte: '532300', sens: 'D', montant: 0.1 },
    { date_operation: '02/01/2026', libelle: 'A', compte: '532300', sens: 'D', montant: 0.2 },
    { date_operation: '02/01/2026', libelle: 'A', compte: '411004', sens: 'C', montant: 0.3 },
  ]);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.totalDebit, 0.3);
  assert.equal(r.totalCredit, 0.3);
});
