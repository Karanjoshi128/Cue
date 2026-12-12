-- 12 Dec 2026: plan prices set in the admin panel (src/lib/plan-prices.ts).
-- Additive only: two new tables, nothing existing changes. Run BEFORE
-- deploying the code that reads them.
--
-- On the VM:
--   sudo -u postgres psql -d cue -c 'set role cue_app' -f 2026-12-12-plan-prices.sql
BEGIN;

CREATE TABLE IF NOT EXISTS "PlanPrice" (
    "plan" "Plan" NOT NULL,
    "monthly" INTEGER NOT NULL,
    "updatedBy" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlanPrice_pkey" PRIMARY KEY ("plan")
);

CREATE TABLE IF NOT EXISTS "RazorpayPlanRef" (
    "razorpayPlanId" TEXT NOT NULL,
    "plan" "Plan" NOT NULL,
    "period" TEXT NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RazorpayPlanRef_pkey" PRIMARY KEY ("razorpayPlanId")
);

CREATE UNIQUE INDEX IF NOT EXISTS "RazorpayPlanRef_plan_period_amountPaise_key" ON "RazorpayPlanRef"("plan", "period", "amountPaise");

COMMIT;
