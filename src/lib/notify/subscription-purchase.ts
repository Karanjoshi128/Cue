import type { Subscription } from "@prisma/client";
import { after } from "next/server";
import { log } from "@/lib/log";
import { platformAdminEmails } from "@/lib/platform-admin";
import { prisma } from "@/lib/prisma";
import { formatRupees, PRICING, STANDARD_PRICES } from "@/lib/pricing";
import { cycleAmountPaise, type RazorpaySubscription } from "@/lib/razorpay";
import { pushDeviceSelect, sendPush } from "./push";

type Purchase = Pick<Subscription, "id" | "plan" | "status" | "purchaseNotifiedAt">;
export type PurchaseSignal = "charge" | "transition";

export function schedulePurchasePush(previous: Purchase, live: RazorpaySubscription, signal: PurchaseSignal) {
  // A webhook can mark the subscription active before the first charge clears.
  // Only a confirmed charge can then qualify, since reactivation can still show one old paid cycle.
  const starting = previous.status === "created" || previous.status === "authenticated";
  if (
    previous.purchaseNotifiedAt ||
    (previous.plan !== "PRO" && previous.plan !== "AGENCY") ||
    (signal === "transition" && !starting) ||
    (live.status !== "active" && live.status !== "authenticated") ||
    live.paid_count !== 1
  ) return;

  try {
    after(async () => {
      await notifySubscriptionPurchase(previous.id).catch(() => log.warn("push", "could not notify the subscription purchase"));
    });
  } catch {
    // Billing can also be synced by scripts outside an HTTP request.
    log.warn("push", "could not schedule the subscription notification");
  }
}

async function notifySubscriptionPurchase(id: string) {
  const subscription = await prisma.subscription.findUnique({
    where: { id },
    include: { workspace: { select: { name: true } } },
  });
  if (!subscription || subscription.purchaseNotifiedAt) return;
  const { plan, status, razorpayPlanId, workspace, workspaceId, createdByEmail } = subscription;
  if ((plan !== "PRO" && plan !== "AGENCY") || (status !== "authenticated" && status !== "active")) return;

  const period = subscription.period === "annual" ? "annual" : "monthly";
  const [ref, devices] = await Promise.all([
    prisma.razorpayPlanRef.findUnique({ where: { razorpayPlanId }, select: { amountPaise: true } }),
    prisma.adminDevice.findMany({
      where: {
        notifySubscriptions: true,
        session: { email: { in: platformAdminEmails() }, expiresAt: { gt: new Date() } },
      },
      select: pushDeviceSelect,
    }),
  ]);

  // Claim before calling FCM so the checkout callback and webhook cannot both send.
  const { count } = await prisma.subscription.updateMany({
    where: { id, purchaseNotifiedAt: null, plan, status: { in: ["active", "authenticated"] } },
    data: { purchaseNotifiedAt: new Date() },
  });
  if (!count) return;

  const paise = ref?.amountPaise ?? cycleAmountPaise(STANDARD_PRICES, plan, period);
  await sendPush(devices, {
    title: `New ${PRICING[plan].name} subscription · ${formatRupees(paise / 100)}/${period === "annual" ? "yr" : "mo"}`,
    body: `${workspace.name} · ${createdByEmail}`,
    data: { type: "subscription", workspaceId },
    tag: `subscription-${id}`,
  });
}
