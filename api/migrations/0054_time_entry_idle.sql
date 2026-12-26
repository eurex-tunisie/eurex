-- 0054 : controle d'inactivite — secondes sans sourie ni clavier pendant un
-- chrono (le front les signale via POST /api/org/timer/idle). Elles
-- decrementent la productivite de « Mes heures ».
ALTER TABLE org_time_entries ADD COLUMN idle_seconds INTEGER DEFAULT 0;
