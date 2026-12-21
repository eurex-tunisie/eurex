-- Miroir PostgreSQL de migrations/0054_time_entry_idle.sql (idempotent).
-- A appliquer AVANT la migration D1 correspondante.
ALTER TABLE org_time_entries ADD COLUMN IF NOT EXISTS idle_seconds BIGINT DEFAULT 0;
