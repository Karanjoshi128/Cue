-- 4 Dec 2026: deleting a workspace from /admin now schedules it 30 days out
-- (restorable until then) instead of deleting at once. Additive and nullable:
-- run BEFORE deploying the code that reads it.
--
-- On the VM:
--   sudo -u postgres psql -d cue -c 'set role cue_app' -f 2026-12-04-workspace-delete-at.sql
ALTER TABLE "Workspace" ADD COLUMN IF NOT EXISTS "deleteAt" TIMESTAMP(3);
