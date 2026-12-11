export type BillingPeriod = "monthly" | "annual";

export const PRICING = {
  FREE: {
    name: "Free",
    monthly: 0,
    annual: 0,
    description: "For trying Cue with a couple of clients.",
    highlights: ["Basic post scheduling", "Standard queue"],
  },
  PRO: {
    name: "Pro",
    monthly: 1499,
    annual: 1199,
    description: "For a growing agency desk.",
    highlights: ["Team post approvals", "Comment inbox for Instagram and YouTube"],
  },
  AGENCY: {
    name: "Agency",
    monthly: 4999,
    annual: 3999,
    description: "For a full roster and a full team.",
    highlights: ["Calendar views by client", "Workspace roles and API access"],
  },
} as const;

export type PricingPlan = keyof typeof PRICING;
export type PaidPricingPlan = Exclude<PricingPlan, "FREE">;

export const BILLING_PERIODS = ["monthly", "annual"] as const;

const rupees = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 0,
});

export function formatRupees(amount: number): string {
  return rupees.format(amount);
}
