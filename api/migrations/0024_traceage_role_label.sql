-- ============================================================
-- 0024 — Colonnes traçabilité/vérification + role_label
-- ============================================================
-- !! BASE PROD UNIQUEMENT : ces 4 colonnes ont été ajoutées en prod
--    le 02/10/2026 par commande directe. Ce fichier sert aux bases
--    FRAÎCHEMENT créées (chaîne de migrations complète).
--    NE PAS l'exécuter sur la prod actuelle (duplicate column).
-- ============================================================
ALTER TABLE org_tasks ADD COLUMN verified_by TEXT;
ALTER TABLE org_tasks ADD COLUMN verified_at TEXT;
ALTER TABLE org_time_entries ADD COLUMN note TEXT;
ALTER TABLE org_users ADD COLUMN role_label TEXT;

-- Compte manager : INSERT de 0023 deplace ici, APRES la creation de la
-- colonne role_label (0023 s'executait avant 0024 : base fraiche en panne).
-- Idempotent (NOT EXISTS) : re-execution sans effet, y compris en prod.
INSERT INTO org_users (id, organization_id, full_name, email, password_hash, role, role_label)
SELECT lower(hex(randomblob(16))), o.id, 'Abla', 'manager@eurex.tn',
       'eurexmgr2026salt1:88cd2dc6ce957938373d196c4ed5a2616dc4d1cef2d28becec71ad1589e4e980',
       'expert', 'manager'
FROM organizations o
WHERE NOT EXISTS (SELECT 1 FROM org_users u WHERE u.email = 'manager@eurex.tn');
