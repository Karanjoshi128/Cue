import Link from "next/link";
import type { PricingLimits } from "@/components/landing/pricing-table";
import { UNDERLINE } from "@/components/landing/hover";
import { PLANS } from "@/lib/plans";
import type { PricingPlan } from "@/lib/pricing";
import { cn } from "@/lib/utils";

// Pieces shared by the homepage pricing section and the /pricing page.

const GB = 1024 * 1024 * 1024;

export type PlanLimitsShown = PricingLimits & { apiKeys: number };

/** A plan's limits, formatted for the pricing cards and the compare table. */
export function planLimits(plan: PricingPlan): PlanLimitsShown {
  const limits = PLANS[plan].limits;
  return {
    clients: limits.clients ?? 0,
    members: limits.members ?? 0,
    posts: (limits.postsPerMonth ?? 0).toLocaleString("en-IN"),
    media: `${Math.round((limits.storageBytes ?? 0) / GB)} GB`,
    apiKeys: limits.apiKeys ?? 0,
  };
}

export function allPlanLimits(): Record<PricingPlan, PlanLimitsShown> {
  return { FREE: planLimits("FREE"), PRO: planLimits("PRO"), AGENCY: planLimits("AGENCY") };
}

/** The small print under the plan cards. */
export function PricingTrustLine() {
  return (
    <p className="text-muted-foreground mx-auto mt-8 flex max-w-[860px] flex-wrap items-center justify-center gap-x-2.5 gap-y-1 text-center text-sm">
      <span>Prices in INR</span>
      <span aria-hidden>·</span>
      <span>Secure payments by Razorpay</span>
      <span aria-hidden>·</span>
      <span>Pro and Agency renew until you turn off auto-renew in Settings</span>
      <span aria-hidden>·</span>
      <Link href="/refund-policy" className={cn("text-foreground font-semibold", UNDERLINE)}>
        Refund policy
      </Link>
    </p>
  );
}

/** The soft glow behind the top of a pricing section. */
export function PricingGlow() {
  return (
    <div
      aria-hidden
      className="absolute inset-x-0 top-0 -z-10 h-[560px] bg-[radial-gradient(70%_100%_at_50%_0%,#e6defd_0%,#f3eefe_45%,transparent_100%)] dark:bg-[radial-gradient(70%_100%_at_50%_0%,#231d45_0%,#15122a_45%,transparent_100%)]"
    />
  );
}
