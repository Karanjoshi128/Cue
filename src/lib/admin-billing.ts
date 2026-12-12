import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requirePlatformAdmin } from "@/lib/admin-guard";
import { BILLING_ENDED, BILLING_GRANTING } from "@/lib/billing";
import { cycleRupees, STANDARD_PRICES } from "@/lib/pricing";
import { PAGE_SIZE } from "@/lib/admin-data";

// Read side of the admin Billing page: revenue, plan mix, subscriptions that
// need a nudge, and checkouts that never finished. Reporting only, over the
// rows billing.ts and guest-checkout.ts already keep; nothing here talks to
// Razorpay or changes a subscription.

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** IST is UTC+5:30 all year (no daylight saving), so "this month" is a fixed offset. */
const IST_OFFSET_MS = 330 * MIN;
/** A halted subscription stops counting as "at risk" after this; by then it has churned. */
const HALTED_AT_RISK_MS = 30 * DAY;
/** A checkout younger than this may still be on Razorpay's payment screen. */
const ABANDONED_AFTER_MS = 30 * MIN;
const ABANDONED_WINDOW_MS = 30 * DAY;

const GRANTING = [...BILLING_GRANTING] as string[];
const ENDED = [...BILLING_ENDED] as string[];

/** Midnight on the 1st of the current month in India, as a UTC instant. */
export function startOfMonthIst(now = new Date()): Date {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - IST_OFFSET_MS);
}

type PricedSub = { plan: string; period: string; razorpayPlanId: string };

/**
 * What a subscription charges per billing cycle, in paise. The Razorpay plan
 * it was bought on knows the exact amount (admin-set prices included); older
 * subscriptions from before plan refs were kept were sold at the standard
 * price. Null for a plan that has no price (Free, Unlimited).
 */
function cyclePaise(sub: PricedSub, refs: Map<string, number>): number | null {
  const ref = refs.get(sub.razorpayPlanId);
  if (ref !== undefined) return ref;
  if (sub.plan !== "PRO" && sub.plan !== "AGENCY") return null;
  return cycleRupees(STANDARD_PRICES, sub.plan, sub.period === "annual" ? "annual" : "monthly") * 100;
}

/** A subscription's share of monthly revenue, in paise: a year's charge counts a twelfth a month. */
function monthlyPaise(sub: PricedSub, refs: Map<string, number>): number {
  const cycle = cyclePaise(sub, refs) ?? 0;
  return sub.period === "annual" ? cycle / 12 : cycle;
}

async function planRefs(): Promise<Map<string, number>> {
  const rows = await prisma.razorpayPlanRef.findMany({ select: { razorpayPlanId: true, amountPaise: true } });
  return new Map(rows.map((r) => [r.razorpayPlanId, r.amountPaise]));
}

/**
 * At risk: a renewal Razorpay is still retrying (pending, still paid for), or
 * renewals that failed for good (halted) in the last 30 days, unless the
 * workspace is paying again on another subscription.
 */
function atRiskWhere(now: Date): Prisma.SubscriptionWhereInput {
  return {
    OR: [
      { status: "pending" },
      {
        status: "halted",
        updatedAt: { gte: new Date(now.getTime() - HALTED_AT_RISK_MS) },
        workspace: { subscriptions: { none: { status: { in: GRANTING } } } },
      },
    ],
  };
}

/** How many subscriptions are at risk, for the Overview's "Needs attention". */
export async function countAtRiskSubscriptions(): Promise<number> {
  await requirePlatformAdmin();
  return prisma.subscription.count({ where: atRiskWhere(new Date()) });
}

export const SUBSCRIPTION_GROUPS = [
  { key: "all", label: "All" },
  { key: "paying", label: "Paying" },
  { key: "at-risk", label: "At risk" },
  { key: "ended", label: "Ended" },
] as const;
export type SubscriptionGroup = (typeof SUBSCRIPTION_GROUPS)[number]["key"];

export function isSubscriptionGroup(v: string | undefined | null): v is SubscriptionGroup {
  return SUBSCRIPTION_GROUPS.some((g) => g.key === v);
}

function groupWhere(group: SubscriptionGroup, now: Date): Prisma.SubscriptionWhereInput {
  if (group === "paying") return { status: { in: GRANTING } };
  if (group === "at-risk") return atRiskWhere(now);
  if (group === "ended") return { status: { in: ENDED } };
  return {};
}

const subscriptionSelect = {
  id: true,
  razorpaySubscriptionId: true,
  razorpayPlanId: true,
  plan: true,
  period: true,
  status: true,
  currentStart: true,
  currentEnd: true,
  cancelAtPeriodEnd: true,
  createdByEmail: true,
  createdAt: true,
  updatedAt: true,
  workspace: { select: { id: true, name: true } },
} satisfies Prisma.SubscriptionSelect;

export async function getBillingPage() {
  await requirePlatformAdmin();
  const now = new Date();
  const monthStart = startOfMonthIst(now);
  const [refs, granting, churned, atRisk, pendingCheckouts] = await Promise.all([
    planRefs(),
    prisma.subscription.findMany({
      where: { status: { in: GRANTING } },
      orderBy: { createdAt: "desc" },
      select: subscriptionSelect,
    }),
    // Churn counts only customers who paid at least once (a first charge sets
    // currentStart); a checkout abandoned at the mandate step isn't churn.
    // updatedAt stands in for when it ended: an ended row is rarely touched again.
    prisma.subscription.findMany({
      where: { status: { in: ENDED }, currentStart: { not: null }, updatedAt: { gte: monthStart } },
      select: subscriptionSelect,
    }),
    prisma.subscription.findMany({ where: atRiskWhere(now), orderBy: { updatedAt: "desc" }, select: subscriptionSelect }),
    prisma.pendingCheckout.findMany({
      where: {
        fulfilledAt: null,
        createdAt: { lt: new Date(now.getTime() - ABANDONED_AFTER_MS), gte: new Date(now.getTime() - ABANDONED_WINDOW_MS) },
      },
      orderBy: { createdAt: "desc" },
      take: 100,
      select: { id: true, razorpaySubscriptionId: true, email: true, workspaceName: true, plan: true, period: true, createdAt: true },
    }),
  ]);

  // Guest checkouts only (signed-in ones never make a PendingCheckout). Skip
  // any whose Razorpay subscription is paying anyway, in case fulfilment made
  // the subscription but never got as far as marking the checkout.
  const paid = pendingCheckouts.length
    ? await prisma.subscription.findMany({
        where: { razorpaySubscriptionId: { in: pendingCheckouts.map((c) => c.razorpaySubscriptionId) }, status: { in: GRANTING } },
        select: { razorpaySubscriptionId: true },
      })
    : [];
  const paidIds = new Set(paid.map((p) => p.razorpaySubscriptionId));
  const abandoned = pendingCheckouts.filter((c) => !paidIds.has(c.razorpaySubscriptionId));

  const value = (s: PricedSub) => monthlyPaise(s, refs);
  const sum = (rows: PricedSub[]) => rows.reduce((t, s) => t + value(s), 0);

  const mrrPaise = sum(granting);
  const ending = granting.filter((s) => s.cancelAtPeriodEnd);
  const newThisMonth = granting.filter((s) => s.createdAt >= monthStart);
  const payingWorkspaces = new Set(granting.map((s) => s.workspace.id)).size;

  const mix = (["PRO", "AGENCY"] as const).flatMap((plan) =>
    (["monthly", "annual"] as const).map((period) => {
      const rows = granting.filter((s) => s.plan === plan && s.period === period);
      return { plan, period, count: rows.length, mrrPaise: sum(rows) };
    }),
  );

  return {
    monthStart,
    mrrPaise,
    arrPaise: mrrPaise * 12,
    endingPaise: sum(ending),
    payingWorkspaces,
    payingSubscriptions: granting.length,
    newThisMonth: { count: newThisMonth.length, mrrPaise: sum(newThisMonth) },
    churned: { count: churned.length, mrrPaise: sum(churned) },
    atRisk: atRisk.map((s) => ({ ...s, cyclePaise: cyclePaise(s, refs) })),
    ending: ending
      .map((s) => ({ ...s, cyclePaise: cyclePaise(s, refs) }))
      .sort((a, b) => (a.currentEnd?.getTime() ?? Infinity) - (b.currentEnd?.getTime() ?? Infinity)),
    mix,
    abandoned,
  };
}

export async function listSubscriptions(opts: {
  group: SubscriptionGroup;
  q?: string;
  page?: number;
  /** For CSV export: every match, no paging. */
  all?: boolean;
}) {
  await requirePlatformAdmin();
  const now = new Date();
  const q = opts.q?.trim();
  // Search narrows the list; the group tabs then count within it.
  const base: Prisma.SubscriptionWhereInput = q
    ? {
        OR: [
          { workspace: { name: { contains: q, mode: "insensitive" } } },
          { workspaceId: q },
          { createdByEmail: { contains: q.toLowerCase() } },
          { razorpaySubscriptionId: q },
        ],
      }
    : {};
  const where: Prisma.SubscriptionWhereInput = { AND: [base, groupWhere(opts.group, now)] };
  const page = Math.max(1, Math.floor(opts.page ?? 1));
  const [refs, total, rows, ...counts] = await Promise.all([
    planRefs(),
    prisma.subscription.count({ where }),
    prisma.subscription.findMany({
      where,
      orderBy: { createdAt: "desc" },
      ...(opts.all ? {} : { skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
      select: subscriptionSelect,
    }),
    ...SUBSCRIPTION_GROUPS.map((g) => prisma.subscription.count({ where: { AND: [base, groupWhere(g.key, now)] } })),
  ]);
  return {
    total,
    page,
    counts: Object.fromEntries(SUBSCRIPTION_GROUPS.map((g, i) => [g.key, counts[i]])) as Record<SubscriptionGroup, number>,
    rows: rows.map((s) => ({ ...s, cyclePaise: cyclePaise(s, refs), monthlyPaise: monthlyPaise(s, refs) })),
  };
}

/** Razorpay's dashboard page for a subscription (opens in the account that owns it). */
export function razorpaySubscriptionUrl(id: string) {
  return `https://dashboard.razorpay.com/app/subscriptions/${encodeURIComponent(id)}`;
}

/** Razorpay's subscription states in plain words, with how worried to be. */
export const SUBSCRIPTION_STATUS: Record<string, { label: string; tone: "good" | "warn" | "bad" | "idle" }> = {
  created: { label: "Checkout started", tone: "idle" },
  authenticated: { label: "Authorised", tone: "good" },
  active: { label: "Active", tone: "good" },
  pending: { label: "Renewal retrying", tone: "warn" },
  halted: { label: "Renewals failed", tone: "bad" },
  cancelled: { label: "Cancelled", tone: "idle" },
  completed: { label: "Completed", tone: "idle" },
  expired: { label: "Expired", tone: "idle" },
  paused: { label: "Paused", tone: "warn" },
};

export function subscriptionStatus(status: string) {
  return SUBSCRIPTION_STATUS[status] ?? { label: status, tone: "idle" as const };
}
