-- 11 Dec 2026: pay first, sign in after (src/lib/guest-checkout.ts).
-- Additive only: one new table, nothing existing changes. Run BEFORE
-- deploying the code that reads it.
--
-- On the VM:
--   sudo -u postgres psql -d cue -c 'set role cue_app' -f 2026-12-11-guest-checkout.sql
BEGIN;

CREATE TABLE IF NOT EXISTS "PendingCheckout" (
    "id" TEXT NOT NULL,
    "razorpaySubscriptionId" TEXT NOT NULL,
    "razorpayPlanId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "workspaceName" TEXT NOT NULL,
    "plan" "Plan" NOT NULL,
    "period" TEXT NOT NULL,
    "ipHash" TEXT,
    "workspaceId" TEXT,
    "fulfilledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PendingCheckout_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "PendingCheckout_razorpaySubscriptionId_key" ON "PendingCheckout"("razorpaySubscriptionId");
CREATE INDEX IF NOT EXISTS "PendingCheckout_email_createdAt_idx" ON "PendingCheckout"("email", "createdAt");
CREATE INDEX IF NOT EXISTS "PendingCheckout_ipHash_createdAt_idx" ON "PendingCheckout"("ipHash", "createdAt");

COMMIT;
