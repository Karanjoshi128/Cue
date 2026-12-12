import type { Plan, Subscription } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/admin-guard";
import { schedulePurchasePush, type PurchaseSignal } from "@/lib/notify/subscription-purchase";
import {
  cancelRazorpaySubscription,
  fetchSubscription,
  type RazorpaySubscription,
} from "@/lib/razorpay";

// Paid plans bought through Razorpay Subscriptions. Razorpay is the source of
// truth: every webhook and every checkout callback re-reads the subscription
// from its API (syncSubscription), so events arriving late, twice or out of
// order can't leave the workspace on the wrong plan.
//
// The workspace's plan follows its subscriptions (applyBilledPlan):
// - a subscription in a paying status sets the plan it was bought for;
// - when the one that set the current plan ends (cancelled at period end,
//   halted after failed renewals, completed), the workspace drops to Free;
// - a workspace with no subscriptions is left alone (plans set by a platform
//   admin, including the internal Unlimited, are never touched).

/** Razorpay statuses that pay for the plan. `pending` = a renewal is being retried. */
export const BILLING_GRANTING = ["authenticated", "active", "pending"] as const;
/** Statuses after which the plan is no longer paid for. */
export const BILLING_ENDED = ["halted", "cancelled", "completed", "expired", "paused"] as const;

/** The audit log's actor for plan changes made by billing. */
export const BILLING_ACTOR = "razorpay";

export function isGranting(status: string): boolean {
  return (BILLING_GRANTING as readonly string[]).includes(status);
}

const fromUnix = (s: number | null | undefined) => (s ? new Date(s * 1000) : null);

/**
 * Copies Razorpay's current state of a subscription Cue created, then moves
 * the workspace's plan to match. Returns null for a subscription Cue doesn't
 * know (another integration on the same account).
 */
export async function syncSubscription(
  razorpaySubscriptionId: string,
  remote?: RazorpaySubscription,
  purchaseSignal?: PurchaseSignal,
): Promise<Subscription | null> {
  const row = await prisma.subscription.findUnique({ where: { razorpaySubscriptionId } });
  if (!row) return null;
  const live = remote ?? (await fetchSubscription(razorpaySubscriptionId));
  const updated = await prisma.subscription.update({
    where: { id: row.id },
    data: {
      status: live.status,
      currentStart: fromUnix(live.current_start) ?? row.currentStart,
      currentEnd: fromUnix(live.current_end) ?? row.currentEnd,
    },
  });
  await applyBilledPlan(row.workspaceId, `Razorpay subscription ${row.razorpaySubscriptionId} is ${live.status}`);
  if (purchaseSignal) schedulePurchasePush(row, live, purchaseSignal);
  return updated;
}

/** Moves a workspace's plan to what its subscriptions pay for (see the top of this file). */
export async function applyBilledPlan(workspaceId: string, reason: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const ws = await tx.workspace.findUnique({ where: { id: workspaceId }, select: { id: true, plan: true } });
    if (!ws || ws.plan === "UNLIMITED") return;

    const subs = await tx.subscription.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "desc" },
      select: { plan: true, status: true },
    });
    const paying = subs.find((s) => isGranting(s.status));
    let next: Plan | null = null;
    if (paying) {
      next = paying.plan;
    } else if (subs.some((s) => s.plan === ws.plan && (BILLING_ENDED as readonly string[]).includes(s.status))) {
      // The plan it's on was bought here and that subscription has ended.
      next = "FREE";
    }
    if (!next || next === ws.plan) return;

    // Conditional on the plan read above, so two syncs at once log one change.
    const { count } = await tx.workspace.updateMany({
      where: { id: ws.id, plan: ws.plan },
      data: { plan: next },
    });
    if (count === 0) return;
    await audit(
      {
        actor: BILLING_ACTOR,
        action: "workspace.plan",
        targetType: "workspace",
        targetId: ws.id,
        workspaceId: ws.id,
        reason,
        details: { from: ws.plan, to: next },
      },
      tx,
    );
  });
}

/** The subscription paying for a workspace's plan now, if any. */
export function currentSubscription(workspaceId: string) {
  return prisma.subscription.findFirst({
    where: { workspaceId, status: { in: [...BILLING_GRANTING] } },
    orderBy: { createdAt: "desc" },
  });
}

/**
 * Before a workspace is deleted for good: stop every subscription still
 * charging it, at once. Throws if Razorpay refuses, so the deletion waits
 * (and is retried) rather than leaving a customer paying for nothing.
 */
export async function cancelWorkspaceSubscriptions(workspaceId: string): Promise<number> {
  const subs = await prisma.subscription.findMany({
    where: { workspaceId, status: { in: [...BILLING_GRANTING] } },
    select: { razorpaySubscriptionId: true },
  });
  for (const s of subs) {
    await cancelRazorpaySubscription(s.razorpaySubscriptionId, false);
  }
  return subs.length;
}
