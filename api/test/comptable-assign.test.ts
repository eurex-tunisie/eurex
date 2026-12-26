// Contrat dropdown <-> API pour l'assignation « comptable » :
// /org/comptables renvoie le rôle effectif (role_label || role, l.6105) et le
// dropdown dashTeam offre comptable + manager. La validation doit accepter
// EXACTEMENT ce set — sinon « Comptable introuvable » à la création d'un
// dossier avec Abla (stockée role='expert' + role_label='manager'), bug
// rapporté en production le 2026-12-21.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');

test('7 validations acceptent comptable OU manager (3 littérales + 4 paramétrées)', () => {
  // littéral : import clients, création dossier, transfert dossier
  const literal = SRC.match(/\(role = 'comptable' OR role_label = 'manager'\)/g) || [];
  assert.equal(literal.length, 3, `3 validations littérales attendues, trouvées : ${literal.length}`);
  // paramétré (bind 'comptable') : tâche PATCH + tâche CREATE + modèle POST/PATCH
  const param = SRC.match(/\(role = \? OR role_label = 'manager'\)/g) || [];
  assert.equal(param.length, 4, `4 validations paramétrées attendues, trouvées : ${param.length}`);
});

test('création de dossier : le comptable choisi dans le dropdown (manager inclus) est accepté', () => {
  const i = SRC.indexOf("orgClientDossiersMatch && method === 'POST'");
  assert.ok(i > 0, 'handler POST clients/:id/dossiers trouvé');
  const block = SRC.slice(i, i + 1400);
  assert.match(block, /\(role = 'comptable' OR role_label = 'manager'\)/, 'validation avec manager');
  // le refus n'a plus lieu pour un manager actif du même org
  assert.ok(!/role = 'comptable' AND is_active = 1"\)\.bind\(compId/.test(block), 'ancien filtre strict absent');
});

test('import clients : Abla (manager) est un comptable valide pour les lignes CSV', () => {
  const i = SRC.indexOf("path === '/api/org/clients/import'");
  assert.ok(i > 0, 'route import trouvée');
  const block = SRC.slice(i, i + 4000);
  assert.match(block, /\(role = 'comptable' OR role_label = 'manager'\) AND is_active = 1/);
  // l'id inexistant reste rejeté (test32 A3b)
  assert.match(block, /!validComps\.has\(compId\)\) \{ errors\.push\(\{ line, name, error: 'Comptable introuvable' \}\)/);
});

test('tâches et modèles : affectation accepte le dossier porté par un manager', () => {
  // createGlobalTask (dashboard) envoie d.comptable_id : si le dossier est
  // porté par Abla, la création de tâche doit passer (4 sites paramétrés).
  const sites = SRC.match(/const comp = await env\.DB\.prepare\("SELECT id FROM org_users WHERE id = \? AND organization_id = \? AND \(role = \? OR role_label = 'manager'\)"\)\.bind\(assigned_comptable_id, user\.organization_id, 'comptable'\)/g) || [];
  assert.equal(sites.length, 4, `4 sites tâche/modèle attendus, trouvés : ${sites.length}`);
});

test('hors périmètre inchangé : renfort et file de vérification restent en role=comptable strict', () => {
  // Renfort (4217) : le dropdown web est filtré role='comptable' — inchangé.
  assert.match(SRC, /SELECT id, full_name FROM org_users WHERE id = \? AND organization_id = \? AND role = \? AND is_active = 1/);
  // File de vérification : verify-queue.test.ts l'exige déjà ainsi.
  assert.ok(SRC.includes("role = 'comptable' AND is_active = 1 AND id IN"), 'requete verify-queue intacte');
  // Fallback par défaut (premier comptable actif) : rôle strict conservé.
  assert.ok(SRC.includes("organization_id = ? AND role = 'comptable' AND is_active = 1 ORDER BY created_at LIMIT 1"), 'fallback défaut strict');
});
