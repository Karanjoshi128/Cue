import crypto from "node:crypto";
import { prisma } from "@/lib/prisma";
import { cycleRupees, PRICING, type BillingPeriod, type PaidPricingPlan, type PlanPrices } from "@/lib/pricing";

// Server-only Razorpay API client for subscriptions. Keys live in the server
// env (never NEXT_PUBLIC_*): the key id goes to the browser per checkout, the
// secret never leaves the server. Live keys are IP-whitelisted to the VM, so
// local development uses test keys.
//
//   RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET   API key pair
//   RAZORPAY_WEBHOOK_SECRET                 the secret set on the dashboard webhook
//   RAZORPAY_PLAN_PRO_MONTHLY ...           plan ids from scripts/razorpay-plans.ts
//                                           (the standard prices; a price set in
//                                           the admin panel gets its own plan,
//                                           see checkoutPlanId)

const API = "https://api.razorpay.com/v1";
const TIMEOUT_MS = 15_000;

const PLAN_ENV: Record<PaidPricingPlan, Record<BillingPeriod, string>> = {
  PRO: { monthly: "RAZORPAY_PLAN_PRO_MONTHLY", annual: "RAZORPAY_PLAN_PRO_ANNUAL" },
  AGENCY: { monthly: "RAZORPAY_PLAN_AGENCY_MONTHLY", annual: "RAZORPAY_PLAN_AGENCY_ANNUAL" },
};

/** How many renewals a subscription allows before Razorpay ends it (10 years). */
export const TOTAL_COUNT: Record<BillingPeriod, number> = { monthly: 120, annual: 10 };

/** What a plan charges per billing cycle at these prices, in paise. */
export function cycleAmountPaise(prices: PlanPrices, plan: PaidPricingPlan, period: BillingPeriod): number {
  return cycleRupees(prices, plan, period) * 100;
}

export function razorpayPlanId(plan: PaidPricingPlan, period: BillingPeriod): string | undefined {
  return process.env[PLAN_ENV[plan][period]] || undefined;
}

/**
 * True when checkout can run: keys, the webhook secret and all four plan ids
 * are set. Without the webhook, renewals and failed charges would never reach
 * Cue, so checkout stays off until it's in place.
 */
export function paymentsConfigured(): boolean {
  const env = process.env;
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET || !env.RAZORPAY_WEBHOOK_SECRET) return false;
  return (Object.keys(PLAN_ENV) as PaidPricingPlan[]).every((plan) =>
    (["monthly", "annual"] as const).every((period) => !!razorpayPlanId(plan, period)),
  );
}

export function razorpayKeyId(): string {
  const id = process.env.RAZORPAY_KEY_ID;
  if (!id) throw new Error("Razorpay is not configured.");
  return id;
}

export class RazorpayError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "RazorpayError";
  }
}

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const id = process.env.RAZORPAY_KEY_ID;
  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!id || !secret) throw new Error("Razorpay is not configured.");
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: "no-store",
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON (an outage page): reported below by status.
  }
  if (!res.ok) {
    const description =
      (json as { error?: { description?: string } } | null)?.error?.description ?? `HTTP ${res.status}`;
    throw new RazorpayError(`Razorpay: ${description}`, res.status);
  }
  return json as T;
}

export interface RazorpayPlan {
  id: string;
  period: string;
  interval: number;
  item: { amount: number; currency: string; name: string };
}

export interface RazorpaySubscription {
  id: string;
  plan_id: string;
  status: string;
  paid_count?: number;
  current_start: number | null;
  current_end: number | null;
  notes: Record<string, string> | unknown[];
}

const checkedPlans = new Map<string, true>();

/**
 * Refuses a plan id whose price or cycle isn't what Cue means to charge, so a
 * wrong env value can never charge a customer the wrong amount. Remembered per
 * process once it matches.
 */
export async function assertPlanMatches(plan: PaidPricingPlan, period: BillingPeriod, planId: string, amountPaise: number) {
  const key = `${planId}:${amountPaise}`;
  if (checkedPlans.has(key)) return;
  const p = await call<RazorpayPlan>("GET", `/plans/${encodeURIComponent(planId)}`);
  if (!planMatches(p, period, amountPaise)) {
    throw new Error(`Razorpay plan ${planId} doesn't match Cue ${PRICING[plan].name} ${period}.`);
  }
  checkedPlans.set(key, true);
}

function planMatches(p: RazorpayPlan, period: BillingPeriod, amountPaise: number): boolean {
  return (
    p.period === (period === "annual" ? "yearly" : "monthly") &&
    p.interval === 1 &&
    p.item.amount === amountPaise &&
    p.item.currency === "INR"
  );
}

function createPlan(plan: PaidPricingPlan, period: BillingPeriod, amountPaise: number) {
  const name = PRICING[plan].name;
  const cycle = period === "annual" ? "yearly" : "monthly";
  return call<RazorpayPlan>("POST", "/plans", {
    period: cycle,
    interval: 1,
    item: {
      name: `Cue ${name} (${cycle})`,
      amount: amountPaise,
      currency: "INR",
      description: `Cue ${name}, one workspace, billed ${cycle}`,
    },
    notes: { cue_plan: `${plan}_${period}`, cue_amount_paise: String(amountPaise) },
  });
}

/**
 * The Razorpay plan to sell a plan on at these prices. Razorpay plans can't
 * change their amount, so each price has its own plan: the one in the env for
 * the standard price, one Cue created earlier for that price, or a new one
 * (made here and remembered in RazorpayPlanRef).
 */
export async function checkoutPlanId(prices: PlanPrices, plan: PaidPricingPlan, period: BillingPeriod): Promise<string> {
  const amountPaise = cycleAmountPaise(prices, plan, period);
  const where = { plan_period_amountPaise: { plan, period, amountPaise } };
  const known = await prisma.razorpayPlanRef.findUnique({ where });
  if (known) {
    await assertPlanMatches(plan, period, known.razorpayPlanId, amountPaise);
    return known.razorpayPlanId;
  }

  let planId: string | undefined;
  const envId = razorpayPlanId(plan, period);
  if (envId) {
    const p = await call<RazorpayPlan>("GET", `/plans/${encodeURIComponent(envId)}`);
    if (planMatches(p, period, amountPaise)) planId = envId;
  }
  if (!planId) {
    const created = await createPlan(plan, period, amountPaise);
    if (!planMatches(created, period, amountPaise)) {
      throw new Error(`Razorpay made a plan that doesn't match Cue ${PRICING[plan].name} ${period}.`);
    }
    planId = created.id;
  }
  // Two checkouts at once may both make a plan for this price: the first one
  // saved wins, and both use it.
  await prisma.razorpayPlanRef.createMany({
    data: [{ razorpayPlanId: planId, plan, period, amountPaise }],
    skipDuplicates: true,
  });
  planId = (await prisma.razorpayPlanRef.findUniqueOrThrow({ where })).razorpayPlanId;
  checkedPlans.set(`${planId}:${amountPaise}`, true);
  return planId;
}

export function createSubscription(input: {
  planId: string;
  totalCount: number;
  notes: Record<string, string>;
}) {
  return call<RazorpaySubscription>("POST", "/subscriptions", {
    plan_id: input.planId,
    total_count: input.totalCount,
    quantity: 1,
    customer_notify: 1,
    notes: input.notes,
  });
}

export function fetchSubscription(id: string) {
  return call<RazorpaySubscription>("GET", `/subscriptions/${encodeURIComponent(id)}`);
}

/** Stops renewal. At cycle end the customer keeps what they paid for. */
export function cancelRazorpaySubscription(id: string, atCycleEnd: boolean) {
  return call<RazorpaySubscription>("POST", `/subscriptions/${encodeURIComponent(id)}/cancel`, {
    cancel_at_cycle_end: atCycleEnd ? 1 : 0,
  });
}

function safeEqualHex(given: string, expected: string): boolean {
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Checkout's success callback: signed with the key secret. */
export function verifyCheckoutSignature(paymentId: string, subscriptionId: string, signature: string): boolean {
  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!secret) return false;
  const expected = crypto.createHmac("sha256", secret).update(`${paymentId}|${subscriptionId}`).digest("hex");
  return safeEqualHex(signature, expected);
}

/** Webhook body: signed with the webhook secret set on the dashboard. */
export function verifyWebhookSignature(rawBody: string, signature: string | null): boolean {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret || !signature) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  return safeEqualHex(signature, expected);
}
