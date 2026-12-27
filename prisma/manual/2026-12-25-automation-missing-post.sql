-- 27 Dec 2026: since when Instagram can't find the post an automation watches
-- (src/lib/automations/engine.ts, pollAccount). Additive only: one new, empty
-- column. Safe to run more than once. Run BEFORE deploying the code that reads
-- it: without the column that code can't load any automation.
--
-- On the VM:
--   sudo -u postgres psql -d cue -v ON_ERROR_STOP=1 -c 'set role cue_app' -f 2026-12-25-automation-missing-post.sql
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "AutomationRule" ADD COLUMN IF NOT EXISTS "mediaMissingSince" TIMESTAMP(3);

COMMIT;
