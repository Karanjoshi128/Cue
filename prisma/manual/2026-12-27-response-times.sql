-- 27 Dec 2026: how long Cue takes to answer, for the admin System page
-- (src/lib/response-times.ts). Additive only: one new table, nothing existing
-- changes. Safe to run more than once. Run BEFORE deploying the code that
-- writes it; without the table Cue works as before and says so in its log.
--
-- On the VM:
--   sudo -u postgres psql -d cue -v ON_ERROR_STOP=1 -c 'set role cue_app' -f 2026-12-27-response-times.sql
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "ResponseTime" (
    "hour" TIMESTAMP(3) NOT NULL,
    "routeGroup" TEXT NOT NULL,
    "bucket" INTEGER NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "errors" INTEGER NOT NULL DEFAULT 0,
    "aborted" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ResponseTime_pkey" PRIMARY KEY ("hour", "routeGroup", "bucket")
);

ALTER TABLE "ResponseTime" ENABLE ROW LEVEL SECURITY;

COMMIT;
