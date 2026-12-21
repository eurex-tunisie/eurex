-- 0039 — documents attendus du lot "AA" octobre 2026 : seed PROD.
-- Les dossier_id / task_id sont des UUID crees en prod : l'INSERT pur
-- declenchait "FOREIGN KEY constraint failed" sur toute base fraiche (vide)
-- et bloquait toute la chaîne de migrations. Chaque ligne est donc un
-- INSERT...SELECT conditionne :
--   - par l'existence de la tache mere (sa presence implique celle du
--     dossier, FK org_tasks.dossier_id) ;
--   - par l'absence de la ligne (idempotent, re-execution sans effet).
-- En prod, les 9 taches existent -> exactement l'effet d'avant ; ailleurs
-- (base vide) -> 0 ligne, pas d'erreur.
-- NOTE : 9 lignes = 9 statements separes et non un seul INSERT avec
-- compound SELECT (VALUES/UNION) : le SQLite embarque refuse les composes
-- au-dela de ~5 termes ("too many terms in compound SELECT").

INSERT INTO org_expected_documents (id, dossier_id, task_id, label, received)
SELECT 'exp_aa_oct_saisie', '8a53eeb3-41c7-4682-b1e8-938910fd7e16', '7b19a2d4-8ce7-4819-a2b6-9ae5134f2b6f', 'Factures et justificatifs du mois d''octobre 2026', 0
FROM (SELECT 1)
WHERE EXISTS (SELECT 1 FROM org_tasks t WHERE t.id = '7b19a2d4-8ce7-4819-a2b6-9ae5134f2b6f')
  AND NOT EXISTS (SELECT 1 FROM org_expected_documents e WHERE e.id = 'exp_aa_oct_saisie');

INSERT INTO org_expected_documents (id, dossier_id, task_id, label, received)
SELECT 'exp_aa_oct_dmi', '8a53eeb3-41c7-4682-b1e8-938910fd7e16', 'cf3b3c07-0d3e-4c01-b7d3-4faffb00b57b', 'Attestation de dépôt DMI - octobre 2026', 0
FROM (SELECT 1)
WHERE EXISTS (SELECT 1 FROM org_tasks t WHERE t.id = 'cf3b3c07-0d3e-4c01-b7d3-4faffb00b57b')
  AND NOT EXISTS (SELECT 1 FROM org_expected_documents e WHERE e.id = 'exp_aa_oct_dmi');

INSERT INTO org_expected_documents (id, dossier_id, task_id, label, received)
SELECT 'exp_aa_oct_paie', '8a53eeb3-41c7-4682-b1e8-938910fd7e16', 'fa3b6997-42e1-4a2d-9ffb-d3a9cc247910', 'Liste de paie - octobre 2026', 0
FROM (SELECT 1)
WHERE EXISTS (SELECT 1 FROM org_tasks t WHERE t.id = 'fa3b6997-42e1-4a2d-9ffb-d3a9cc247910')
  AND NOT EXISTS (SELECT 1 FROM org_expected_documents e WHERE e.id = 'exp_aa_oct_paie');

INSERT INTO org_expected_documents (id, dossier_id, task_id, label, received)
SELECT 'exp_aa_oct_tej', '8a53eeb3-41c7-4682-b1e8-938910fd7e16', '7c4e3098-c50b-4061-a396-48b48d2716e0', 'Demande de certificat TEJ - octobre 2026', 0
FROM (SELECT 1)
WHERE EXISTS (SELECT 1 FROM org_tasks t WHERE t.id = '7c4e3098-c50b-4061-a396-48b48d2716e0')
  AND NOT EXISTS (SELECT 1 FROM org_expected_documents e WHERE e.id = 'exp_aa_oct_tej');

INSERT INTO org_expected_documents (id, dossier_id, task_id, label, received)
SELECT 'exp_aa_t3_cnss', '8a53eeb3-41c7-4682-b1e8-938910fd7e16', '04c1ad2b-3274-43ea-a18c-debdd5afcdcd', 'Bordereaux CNSS T3 2026 (juillet-août-septembre)', 0
FROM (SELECT 1)
WHERE EXISTS (SELECT 1 FROM org_tasks t WHERE t.id = '04c1ad2b-3274-43ea-a18c-debdd5afcdcd')
  AND NOT EXISTS (SELECT 1 FROM org_expected_documents e WHERE e.id = 'exp_aa_t3_cnss');

INSERT INTO org_expected_documents (id, dossier_id, task_id, label, received)
SELECT 'exp_aa_oct_ca_tva', '8a53eeb3-41c7-4682-b1e8-938910fd7e16', 'e928c1ea-a2de-4c46-89a1-23cf925792d2', 'Déclaration CA en suspension de TVA - octobre 2026', 0
FROM (SELECT 1)
WHERE EXISTS (SELECT 1 FROM org_tasks t WHERE t.id = 'e928c1ea-a2de-4c46-89a1-23cf925792d2')
  AND NOT EXISTS (SELECT 1 FROM org_expected_documents e WHERE e.id = 'exp_aa_oct_ca_tva');

INSERT INTO org_expected_documents (id, dossier_id, task_id, label, received)
SELECT 'exp_aa_oct_ach_tva', '8a53eeb3-41c7-4682-b1e8-938910fd7e16', '5d4aa862-9290-4145-be6b-c65990c5367b', 'Déclaration des achats en suspension de TVA - octobre 2026', 0
FROM (SELECT 1)
WHERE EXISTS (SELECT 1 FROM org_tasks t WHERE t.id = '5d4aa862-9290-4145-be6b-c65990c5367b')
  AND NOT EXISTS (SELECT 1 FROM org_expected_documents e WHERE e.id = 'exp_aa_oct_ach_tva');

INSERT INTO org_expected_documents (id, dossier_id, task_id, label, received)
SELECT 'exp_aa_ef_balance', '8a53eeb3-41c7-4682-b1e8-938910fd7e16', 'c94e7c53-2fb9-4b61-8fe3-f0d18f1defd9', 'Balance générale 2026', 0
FROM (SELECT 1)
WHERE EXISTS (SELECT 1 FROM org_tasks t WHERE t.id = 'c94e7c53-2fb9-4b61-8fe3-f0d18f1defd9')
  AND NOT EXISTS (SELECT 1 FROM org_expected_documents e WHERE e.id = 'exp_aa_ef_balance');

INSERT INTO org_expected_documents (id, dossier_id, task_id, label, received)
SELECT 'exp_aa_ef_gl', '8a53eeb3-41c7-4682-b1e8-938910fd7e16', 'c94e7c53-2fb9-4b61-8fe3-f0d18f1defd9', 'Grand livre 2026', 0
FROM (SELECT 1)
WHERE EXISTS (SELECT 1 FROM org_tasks t WHERE t.id = 'c94e7c53-2fb9-4b61-8fe3-f0d18f1defd9')
  AND NOT EXISTS (SELECT 1 FROM org_expected_documents e WHERE e.id = 'exp_aa_ef_gl');
