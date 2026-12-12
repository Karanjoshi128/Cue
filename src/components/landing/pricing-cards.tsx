"use client";

import { useRef, useState } from "react";
import { ArrowRight, Check } from "lucide-react";
import { AccountCta } from "@/components/landing/landing-account";
import {
  PricingCheckout,
  prefetchCheckout,
  razorpayShowing,
  readPageScroll,
  restorePageScroll,
} from "@/components/landing/pricing-checkout";
import { LIFT, NUDGE } from "@/components/landing/hover";
import type { PricingLimits } from "@/components/landing/pricing-table";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import {
  BILLING_PERIODS,
  formatRupees,
  priceFor,
  PRICING,
  type BillingPeriod,
  type PaidPricingPlan,
  type PlanPrices,
  type PricingPlan,
} from "@/lib/pricing";
import { cn } from "@/lib/utils";

const PLANS = ["FREE", "PRO", "AGENCY"] as const;

// The small tag in each card's top corner.
const TAGS: Record<PricingPlan, string | null> = {
  FREE: "No card needed",
  PRO: "Most popular",
  AGENCY: null,
};

// The plan each card builds on, for its "Everything in â€¦, and:" heading.
const BUILDS_ON: Record<PricingPlan, PricingPlan | null> = {
  FREE: null,
  PRO: "FREE",
  AGENCY: "PRO",
};

const CTA =
  "group/btn inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-full px-5 text-base font-bold whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-4";

function plural(n: number, word: string) {
  return `${n.toLocaleString("en-IN")} ${word}${n === 1 ? "" : "s"}`;
}

/** The limits of a plan as checklist lines. */
function limitLines(limits: PricingLimits) {
  return [
    plural(limits.clients, "client"),
    plural(limits.members, "teammate"),
    `${limits.posts} posts a month`,
    `${limits.media} of media`,
  ];
}

export function PricingCards({
  limits,
  prices,
  previewCheckout,
  turnstileSiteKey,
}: {
  limits: Record<PricingPlan, PricingLimits>;
  /** Live monthly prices (set in the admin panel). */
  prices: PlanPrices;
  previewCheckout: boolean;
  turnstileSiteKey?: string;
}) {
  const [period, setPeriod] = useState<BillingPeriod>("monthly");
  const [checkout, setCheckout] = useState<{ plan: PaidPricingPlan; period: BillingPeriod } | null>(null);
  // While Razorpay's own window is open on top, this dialog steps back: no
  // focus trap or outside-click close, which would fight Razorpay's frame.
  const [paying, setPaying] = useState(false);
  // The page's scroll styles before the dialog opened, put back once it and
  // Razorpay are both closed (see restorePageScroll).
  const pageScroll = useRef<ReturnType<typeof readPageScroll> | null>(null);

  return (
    <Dialog
      modal={!paying}
      disablePointerDismissal={paying}
      onOpenChange={(open, details) => {
        if (open) {
          pageScroll.current ??= readPageScroll();
          return;
        }
        // Only while Razorpay's window is actually up: if it has gone, the
        // dialog always closes.
        if (paying && razorpayShowing()) return details.cancel();
        setPaying(false);
        setCheckout(null);
        const saved = pageScroll.current;
        pageScroll.current = null;
        // Once the dialog's own scroll lock has let go (its content unmounts
        // on close, so there's no "close finished" event to wait for).
        if (saved) for (const ms of [0, 250]) window.setTimeout(() => restorePageScroll(saved), ms);
      }}
    >
      <div className="mt-10 sm:mt-12">
        <fieldset className="mx-auto flex w-fit gap-1 rounded-full border border-foreground/10 bg-card p-1 shadow-[0_6px_20px_-12px_rgb(40_20_90/0.35)]">
          <legend className="sr-only">Billing period</legend>
          {BILLING_PERIODS.map((option) => (
            <label key={option} className="cursor-pointer">
              <input
                className="peer sr-only"
                type="radio"
                name="pricing-billing"
                value={option}
                checked={period === option}
                onChange={() => setPeriod(option)}
              />
              <span
                className={cn(
                  "flex min-h-10 items-center gap-2 rounded-full px-4 text-[15px] font-semibold transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-current",
                  period === option
                    ? "bg-[#ece8ff] text-[#2b1f73] dark:bg-[#2a2450] dark:text-white"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {option === "monthly" ? "Pay monthly" : "Pay yearly"}
                {option === "annual" && (
                  <span className="rounded-full bg-[#1e9e72] px-2 py-0.5 text-[11px] font-bold whitespace-nowrap text-white">
                    Save 20%
                  </span>
                )}
              </span>
            </label>
          ))}
        </fieldset>

        <div className="mx-auto mt-8 grid max-w-[1080px] gap-5 sm:mt-10 lg:grid-cols-3 lg:items-stretch">
          {PLANS.map((plan) => {
            const row = PRICING[plan];
            const highlighted = plan === "PRO";
            const price = priceFor(prices, plan, period);
            const tag = TAGS[plan];
            const base = BUILDS_ON[plan];
            const label = plan === "FREE" ? "Start for free" : `Get ${row.name}`;
            const button = (
              <>
                {label}
                <ArrowRight aria-hidden className={cn("size-[18px]", NUDGE)} />
              </>
            );

            return (
              <article
                key={plan}
                aria-labelledby={`pricing-plan-${plan}`}
                className={cn(
                  "relative flex flex-col rounded-[22px] bg-card transition-shadow",
                  highlighted
                    ? "border-2 border-[#6e5dff] shadow-[0_24px_48px_-24px_#6e5dff] dark:border-[#8f80ff]"
                    : "border border-foreground/10 shadow-[0_10px_30px_-22px_rgb(40_20_90/0.5)] hover:shadow-[0_18px_40px_-24px_rgb(40_20_90/0.55)]",
                )}
              >
                <div className={cn("px-6 pt-6 pb-6 sm:px-7", highlighted && "px-[23px] pt-[23px] sm:px-[27px]")}>
                  <div className="flex min-h-7 items-start justify-between gap-3">
                    <h3
                      id={`pricing-plan-${plan}`}
                      className="font-display text-[2.5rem] leading-none font-extrabold tracking-[-0.04em]"
                    >
                      {row.name}
                    </h3>
                    {tag && (
                      <span
                        className={cn(
                          "mt-1 rounded-full px-2.5 py-1 text-xs font-bold whitespace-nowrap",
                          highlighted
                            ? "bg-[#ff9e7d] text-[#361c14]"
                            : "bg-foreground/[0.06] text-muted-foreground",
                        )}
                      >
                        {tag}
                      </span>
                    )}
                  </div>
                  <p className="mt-3 text-[15px] lg:min-h-[2.75rem] leading-snug text-muted-foreground">{row.description}</p>

                  <div aria-live="polite" aria-atomic="true" className="mt-5">
                    <p className="flex flex-wrap items-baseline gap-x-1.5">
                      <span className="font-display text-[2.75rem] leading-none font-extrabold tracking-[-0.045em] tabular-nums">
                        {formatRupees(price)}
                      </span>
                      <span className="text-sm font-medium whitespace-nowrap text-muted-foreground">
                        {plan === "FREE" ? "forever" : "/ month"}
                      </span>
                    </p>
                    <p className="mt-2 min-h-5 text-[13px] font-medium text-muted-foreground">
                      {plan === "FREE"
                        ? "Per workspace"
                        : period === "annual"
                          ? `Per workspace, billed yearly at ${formatRupees(price * 12)}`
                          : "Per workspace, billed monthly"}
                    </p>
                  </div>
                </div>

                <div
                  className={cn(
                    "flex flex-1 flex-col border-t border-foreground/10 px-6 pt-6 pb-7 sm:px-7",
                    highlighted && "px-[23px] pb-[27px] sm:px-[27px]",
                  )}
                >
                  {plan === "FREE" ? (
                    <AccountCta
                      label={button}
                      signedInLabel={button}
                      className={cn(
                        CTA,
                        LIFT,
                        "border-2 border-[#6e5dff] text-[#4a3bd6] hover:bg-[#6e5dff]/[0.06] dark:border-[#8f80ff] dark:text-[#c7bfff]",
                      )}
                    />
                  ) : (
                    <DialogTrigger
                      onClick={() => setCheckout({ plan, period })}
                      onPointerEnter={previewCheckout ? undefined : prefetchCheckout}
                      onFocus={previewCheckout ? undefined : prefetchCheckout}
                      className={cn(
                        CTA,
                        LIFT,
                        highlighted
                          ? "bg-gradient-to-r from-[#2b1f73] via-[#5a48f0] to-[#8f80ff] text-white hover:shadow-lg"
                          : "border-2 border-[#6e5dff] text-[#4a3bd6] hover:bg-[#6e5dff]/[0.06] dark:border-[#8f80ff] dark:text-[#c7bfff]",
                      )}
                    >
                      {button}
                    </DialogTrigger>
                  )}

                  <p className="mt-6 text-sm font-semibold">
                    {base ? `Everything in ${PRICING[base].name}, and:` : `${row.name} includes:`}
                  </p>
                  <ul className="mt-3 space-y-2 text-[15px]">
                    {[...limitLines(limits[plan]), ...row.highlights].map((line) => (
                      <li key={line} className="flex items-start gap-2.5">
                        <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-[#1e9e72]" strokeWidth={2.5} />
                        <span>{line}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </article>
            );
          })}
        </div>
      </div>
      {checkout && (
        <PricingCheckout
          plan={checkout.plan}
          prices={prices}
          initialPeriod={checkout.period}
          preview={previewCheckout}
          onPayingChange={setPaying}
          turnstileSiteKey={turnstileSiteKey}
        />
      )}
    </Dialog>
  );
}
