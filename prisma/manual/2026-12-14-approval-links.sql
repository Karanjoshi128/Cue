-- Approval links + AI/API YouTube approval (feat/approval-links).
-- Run on the VM before merging:
--   sudo -u postgres psql -d cue -v ON_ERROR_STOP=1 -c 'set role cue_app' -f this.sql
BEGIN;

ALTER TABLE "Post" ADD COLUMN IF NOT EXISTS "createdVia" TEXT NOT NULL DEFAULT 'app';
ALTER TABLE "Post" ADD COLUMN IF NOT EXISTS "requiresApproval" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Post" ADD COLUMN IF NOT EXISTS "approvedHash" TEXT;
ALTER TABLE "Post" ADD COLUMN IF NOT EXISTS "approvedAt" TIMESTAMP(3);
ALTER TABLE "Post" ADD COLUMN IF NOT EXISTS "approvedBy" TEXT;

-- Per-person switch (admin Users page): skip the YouTube rule for the API and connector.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "youtubeRuleExempt" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "ApprovalLink" (
    "id" TEXT NOT NULL,
    "postId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "tokenEnc" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "createdByEmail" TEXT NOT NULL,
    "createdByName" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "viewedAt" TIMESTAMP(3),
    "codeHash" TEXT,
    "codeExpiresAt" TIMESTAMP(3),
    "codeAttempts" INTEGER NOT NULL DEFAULT 0,
    "codeSentAt" TIMESTAMP(3),
    "codesInWindow" INTEGER NOT NULL DEFAULT 0,
    "codeWindowAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ApprovalLink_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ApprovalLink_postId_fkey" FOREIGN KEY ("postId")
        REFERENCES "Post"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "ApprovalLink_tokenHash_key" ON "ApprovalLink"("tokenHash");
CREATE INDEX IF NOT EXISTS "ApprovalLink_postId_idx" ON "ApprovalLink"("postId");

CREATE TABLE IF NOT EXISTS "ApprovalEvent" (
    "id" TEXT NOT NULL,
    "postId" TEXT NOT NULL,
    "linkId" TEXT,
    "decision" "ApprovalStatus" NOT NULL,
    "actorEmail" TEXT NOT NULL,
    "actorName" TEXT,
    "via" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ApprovalEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ApprovalEvent_postId_fkey" FOREIGN KEY ("postId")
        REFERENCES "Post"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "ApprovalEvent_postId_createdAt_idx" ON "ApprovalEvent"("postId", "createdAt");

-- One-click approval from the emailed button, and how each decision was verified.
ALTER TABLE "ApprovalLink" ADD COLUMN IF NOT EXISTS "emailTokenHash" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "ApprovalLink_emailTokenHash_key" ON "ApprovalLink"("emailTokenHash");
ALTER TABLE "ApprovalEvent" ADD COLUMN IF NOT EXISTS "verifiedBy" TEXT;

ALTER TABLE "ApprovalLink" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ApprovalEvent" ENABLE ROW LEVEL SECURITY;

COMMIT;
