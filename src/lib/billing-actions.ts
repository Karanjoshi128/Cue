"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getAuth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import type { ActionResult } from "@/lib/action-result";
import { PRICING, type BillingPeriod, type PaidPricingPlan } from "@/lib/pricing";
import { PLANS } from "@/lib/plans";
import {
  assertPlanMatches,
  cancelRazorpaySubscription,
  createSubscription,
  paymentsConfigured,
  razorpayKeyId,
  razorpayPlanId,
  TOTAL_COUNT,
  verifyCheckoutSignature,
} from "@/lib/razorpay";
import { currentSubscription, isGranting, syncSubscription } from "@/lib/billing";

// Checkout and auto-renew controls. Only a workspace admin can pay for or
// cancel a workspace's plan. Failures are returned, not thrown, so the
// customer reads the real reason (see action-result.ts).

const NOT_AVAILABLE =
  "Online payment isn't available right now. Email hello@trycue.space and we'll set up your plan.";
const SIGN_IN = "Sign in to continue.";
/** Checkout attempts one workspace may start per hour (each makes a Razorpay subscription). */
const STARTS_PER_HOUR = 10;

const fail = (error: string) => ({ ok: false as const, error });

/** The signed-in person's ADMIN membership of a live workspace, or null. */
async function adminWorkspace(workspaceId: string) {
  const auth = await getAuth();
  if (!auth.user || !auth.email || auth.viewAs || auth.blocked) return null;
  const m = await prisma.membership.findFirst({
    where: {
      userId: auth.user.id,
      workspaceId,
      role: "ADMIN",
      workspace: { suspendedAt: null, deleteAt: null },
    },
    select: { workspace: { select: { id: true, name: true, plan: true } } },
  });
  return m ? { email: auth.email, workspace: m.workspace } : null;
}

const startInput = z.object({
  workspaceId: z.string().min(1).max(100),
  plan: z.enum(["PRO", "AGENCY"]),
  period: z.enum(["monthly", "annual"]),
});

export type CheckoutStart = {
  keyId: string;
  subscriptionId: string;
  email: string;
  description: string;
};

/** Creates the Razorpay subscription the checkout window will authorise. */
export async function startCheckout(input: unknown): Promise<ActionResult<CheckoutStart>> {
  const parsed = startInput.safeParse(input);
  if (!parsed.success) return fail("Choose a plan and billing period.");
  const { workspaceId, plan, period } = parsed.data as {
    workspaceId: string;
    plan: PaidPricingPlan;
    period: BillingPeriod;
  };
  if (!paymentsConfigured()) return fail(NOT_AVAILABLE);

  const admin = await adminWorkspace(workspaceId);
  if (!admin) return fail("Only an admin of this workspace can buy a plan for it. " + SIGN_IN);
  const { workspace, email } = admin;
  if (workspace.plan === "UNLIMITED") return fail(`${workspace.name} already has every feature.`);

  const existing = await currentSubscription(workspace.id);
  if (existing) {
    return fail(
      `${workspace.name} already pays for ${PLANS[existing.plan].label} (${existing.period}). ` +
        "To change plans, email hello@trycue.space.",
    );
  }
  const recent = await prisma.subscription.count({
    where: { workspaceId: workspace.id, createdAt: { gt: new Date(Date.now() - 60 * 60 * 1000) } },
  });
  if (recent >= STARTS_PER_HOUR) return fail("Too many checkout attempts. Try again in an hour.");

  const planId = razorpayPlanId(plan, period)!;
  try {
    await assertPlanMatches(plan, period, planId);
    const sub = await createSubscription({
      planId,
      totalCount: TOTAL_COUNT[period],
      notes: { workspaceId: workspace.id, plan, period },
    });
    await prisma.subscription.create({
      data: {
        workspaceId: workspace.id,
        razorpaySubscriptionId: sub.id,
        razorpayPlanId: planId,
        plan,
        period,
        status: sub.status,
        createdByEmail: email,
      },
    });
    return {
      ok: true,
      data: {
        keyId: razorpayKeyId(),
        subscriptionId: sub.id,
        email,
        description: `Cue ${PRICING[plan].name}, ${period === "annual" ? "billed yearly" : "billed monthly"} · ${workspace.name}`,
      },
    };
  } catch (e) {
    console.error("[billing] checkout start failed:", e);
    return fail("We couldn't start the payment. Try again in a minute, or email hello@trycue.space.");
  }
}

const confirmInput = z.object({
  razorpay_payment_id: z.string().min(1).max(100),
  razorpay_subscription_id: z.string().min(1).max(100),
  razorpay_signature: z.string().min(1).max(200),
});

/**
 * Checkout's success callback. The signature proves Razorpay sent it; the
 * plan itself is set from Razorpay's own record of the subscription.
 */
export async function confirmCheckout(
  input: unknown,
): Promise<ActionResult<{ active: boolean; plan: string; workspace: string }>> {
  const parsed = confirmInput.safeParse(input);
  if (!parsed.success) return fail("The payment response was incomplete.");
  const p = parsed.data;
  if (!verifyCheckoutSignature(p.razorpay_payment_id, p.razorpay_subscription_id, p.razorpay_signature)) {
    return fail("We couldn't verify this payment. If you were charged, email hello@trycue.space.");
  }
  const row = await prisma.subscription.findUnique({
    where: { razorpaySubscriptionId: p.razorpay_subscription_id },
    select: { workspaceId: true },
  });
  if (!row || !(await adminWorkspace(row.workspaceId))) return fail(SIGN_IN);
  try {
    const synced = await syncSubscription(p.razorpay_subscription_id);
    if (!synced) return fail(SIGN_IN);
    const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: row.workspaceId }, select: { name: true } });
    revalidatePath("/settings");
    return {
      ok: true,
      data: { active: isGranting(synced.status), plan: PLANS[synced.plan].label, workspace: ws.name },
    };
  } catch (e) {
    console.error("[billing] checkout confirm failed:", e);
    // Paid, but Razorpay couldn't be read back: the webhook finishes the job.
    return { ok: true, data: { active: false, plan: "", workspace: "" } };
  }
}

/**
 * Stops auto-renew for the active workspace's plan. A subscription already
 * charged keeps the plan to the end of the period it paid for; one not yet
 * charged ends now.
 */
export async function cancelAutoRenew(): Promise<ActionResult<{ until: string | null }>> {
  const auth = await getAuth();
  if (!auth.user) return fail(SIGN_IN);
  if (!(await adminWorkspace(auth.user.workspaceId))) return fail("Only a workspace admin can change billing.");
  const sub = await currentSubscription(auth.user.workspaceId);
  if (!sub) return fail("This workspace has no plan that renews.");
  if (sub.cancelAtPeriodEnd) return { ok: true, data: { until: sub.currentEnd?.toISOString() ?? null } };
  const atCycleEnd = sub.status === "active";
  try {
    const remote = await cancelRazorpaySubscription(sub.razorpaySubscriptionId, atCycleEnd);
    await prisma.subscription.update({ where: { id: sub.id }, data: { cancelAtPeriodEnd: atCycleEnd } });
    const synced = await syncSubscription(sub.razorpaySubscriptionId, remote);
    revalidatePath("/settings");
    return { ok: true, data: { until: atCycleEnd ? (synced?.currentEnd?.toISOString() ?? null) : null } };
  } catch (e) {
    console.error("[billing] cancel failed:", e);
    return fail("We couldn't reach Razorpay to cancel. Try again, or email hello@trycue.space.");
  }
}
