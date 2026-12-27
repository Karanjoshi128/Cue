-- 27 Dec 2026: indexes for the Queue and the API's post list, which now read
-- a page at a time (src/lib/queue.ts, GET /api/v1/posts). Additive only: five
-- indexes, nothing existing changes. Safe to run more than once, before or
-- after the deploy: without them everything works, only slower.
--
-- On the VM:
--   sudo -u postgres psql -d cue -v ON_ERROR_STOP=1 -c 'set role cue_app' -f 2026-12-27-post-list-indexes.sql
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS "Post_clientId_createdAt_id_idx" ON "Post"("clientId", "createdAt" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "Post_clientId_status_scheduledAt_idx" ON "Post"("clientId", "status", "scheduledAt");
CREATE INDEX IF NOT EXISTS "PostTarget_postId_idx" ON "PostTarget"("postId");
CREATE INDEX IF NOT EXISTS "MediaAsset_postId_idx" ON "MediaAsset"("postId");
CREATE INDEX IF NOT EXISTS "Comment_postId_idx" ON "Comment"("postId");

COMMIT;
