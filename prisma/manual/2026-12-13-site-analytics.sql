-- 13 Dec 2026: Cue's own cookie-free analytics for the public pages
-- (src/lib/site-analytics, /admin/analytics). Additive only: two new tables,
-- nothing existing changes. Safe to run more than once. Run BEFORE deploying
-- the code that writes them.
--
-- On the VM:
--   sudo -u postgres psql -d cue -c 'set role cue_app' -f 2026-12-13-site-analytics.sql
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "SiteVisit" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "visitorHash" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "pageviews" INTEGER NOT NULL DEFAULT 0,
    "engagedSeconds" INTEGER NOT NULL DEFAULT 0,
    "landingPath" TEXT NOT NULL,
    "exitPath" TEXT,
    "currentPath" TEXT,
    "referrer" TEXT,
    "source" TEXT NOT NULL,
    "medium" TEXT NOT NULL,
    "campaign" TEXT,
    "deviceType" TEXT,
    "os" TEXT,
    "browser" TEXT,
    "country" TEXT,
    "language" TEXT,

    CONSTRAINT "SiteVisit_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "SitePageView" (
    "id" TEXT NOT NULL,
    "visitId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "seconds" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SitePageView_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "SiteVisit_key_key" ON "SiteVisit"("key");
CREATE INDEX IF NOT EXISTS "SiteVisit_startedAt_idx" ON "SiteVisit"("startedAt");
CREATE INDEX IF NOT EXISTS "SiteVisit_lastSeenAt_idx" ON "SiteVisit"("lastSeenAt");
CREATE INDEX IF NOT EXISTS "SiteVisit_visitorHash_startedAt_idx" ON "SiteVisit"("visitorHash", "startedAt");
CREATE INDEX IF NOT EXISTS "SitePageView_visitId_createdAt_idx" ON "SitePageView"("visitId", "createdAt");
CREATE INDEX IF NOT EXISTS "SitePageView_createdAt_idx" ON "SitePageView"("createdAt");
CREATE INDEX IF NOT EXISTS "SitePageView_path_createdAt_idx" ON "SitePageView"("path", "createdAt");

DO $$ BEGIN
  ALTER TABLE "SitePageView" ADD CONSTRAINT "SitePageView_visitId_fkey"
    FOREIGN KEY ("visitId") REFERENCES "SiteVisit"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

COMMIT;
