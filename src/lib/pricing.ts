export type BillingPeriod = "monthly" | "annual";

// Plan names, blurbs and the STANDARD monthly prices. The live prices can be
// changed in the admin panel (Pricing, src/lib/plan-prices.ts), so read
// prices through PlanPrices and priceFor, never from here directly.
export const PRICING = {
  FREE: {
    name: "Free",
    monthly: 0,
    description: "For trying Cue with a couple of clients.",
    highlights: ["Basic post scheduling", "Standard queue"],
  },
  PRO: {
    name: "Pro",
    monthly: 1499,
    description: "For a growing agency desk.",
    highlights: ["Team post approvals", "Comment inbox for Instagram and YouTube"],
  },
  AGENCY: {
    name: "Agency",
    monthly: 4999,
    description: "For a full roster and a full team.",
    highlights: ["Calendar views by client", "Workspace roles and API access"],
  },
} as const;

export type PricingPlan = keyof typeof PRICING;
export type PaidPricingPlan = Exclude<PricingPlan, "FREE">;

export const BILLING_PERIODS = ["monthly", "annual"] as const;

/** Monthly price of each paid plan, in whole rupees. */
export type PlanPrices = Record<PaidPricingPlan, number>;

export const STANDARD_PRICES: PlanPrices = { PRO: PRICING.PRO.monthly, AGENCY: PRICING.AGENCY.monthly };

/** The highest monthly price the admin panel accepts, in rupees. */
export const MAX_MONTHLY_PRICE = 1_000_000;

/** Paying yearly takes 20% off, to the nearest rupee (never below ₹1). */
export function annualPerMonth(monthly: number): number {
  return Math.max(1, Math.round(monthly * 0.8));
}

/** What a plan costs per month on a billing period, in rupees. */
export function priceFor(prices: PlanPrices, plan: PricingPlan, period: BillingPeriod): number {
  if (plan === "FREE") return 0;
  const monthly = prices[plan];
  return period === "annual" ? annualPerMonth(monthly) : monthly;
}

/** What one billing cycle charges (a month, or a year paid at once), in rupees. */
export function cycleRupees(prices: PlanPrices, plan: PaidPricingPlan, period: BillingPeriod): number {
  return priceFor(prices, plan, period) * (period === "annual" ? 12 : 1);
}

const rupees = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 0,
});

export function formatRupees(amount: number): string {
  return rupees.format(amount);
}
