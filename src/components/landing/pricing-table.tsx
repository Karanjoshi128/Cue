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
import { LIFT, NUDGE, SPRING } from "@/components/landing/hover";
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
const COLUMNS = ["Clients", "Teammates", "Posts a month", "Media"] as const;
const GRID =
  "lg:grid lg:grid-cols-[minmax(0,2.15fr)_repeat(4,minmax(0,1fr))_minmax(9.5rem,1.3fr)] lg:items-center lg:gap-x-3";
const CTA = "group/btn inline-flex items-center justify-center gap-2 rounded-full px-5 py-3.5 text-base font-bold whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-4";

export type PricingLimits = {
  clients: number;
  members: number;
  posts: string;
  media: string;
};

export function PricingTable({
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
    <div className="mt-12">
      <fieldset className="mx-auto mb-6 flex w-fit gap-1 rounded-full border border-foreground/15 bg-card p-1 sm:mb-8">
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
            <span className={cn(
              "flex min-h-10 items-center gap-2 rounded-full px-3 text-sm font-semibold transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-current sm:px-4",
              period === option ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground",
            )}>
              {option === "monthly" ? "Monthly" : "Annual"}
              {option === "annual" && (
                <span className="rounded-full bg-[#e6defd] px-2 py-1 text-[11px] font-bold whitespace-nowrap text-[#443283]">
                  Save 20%
                </span>
              )}
            </span>
          </label>
        ))}
      </fieldset>

      <div aria-hidden className={cn("hidden border border-transparent px-6 pb-3.5 text-xs font-bold tracking-[0.1em] text-muted-foreground uppercase xl:px-8", GRID)}>
        <span>Plan</span>
        {COLUMNS.map((column) => <span key={column}>{column}</span>)}
      </div>
      <div className="border-y-2 border-foreground/85">
        {PLANS.map((plan) => {
          const row = PRICING[plan];
          const capacity = limits[plan];
          const numbers = [capacity.clients, capacity.members, capacity.posts, capacity.media];
          const highlighted = plan === "PRO";
          const muted = highlighted ? "text-white/95" : "text-muted-foreground";
          const price = priceFor(prices, plan, period);
          const perClient = Math.round(price / capacity.clients);
          const label = plan === "FREE" ? "Start for free" : `Get ${row.name}`;
          const button = <>{label}<ArrowRight aria-hidden className={cn("size-[18px]", NUDGE)} /></>;

          return (
            <article
              key={plan}
              aria-labelledby={`pricing-plan-${plan}`}
              className={cn(
                "relative my-4 rounded-[24px] border border-transparent px-5 py-7 sm:px-6 lg:my-0 xl:px-8",
                GRID,
                highlighted
                  ? "group/pro bg-[#6e5dff] pt-10 pb-9 text-white shadow-[0_16px_36px_-18px_#6e5dff] lg:py-9"
                  : "border-foreground/10 bg-card/60 transition-colors hover:bg-card lg:border-transparent lg:bg-transparent lg:py-8",
              )}
            >
              {highlighted && (
                <span className={cn(
                  "absolute -top-3 left-5 rotate-6 rounded-full bg-[#ff9e7d] px-4 py-2 text-sm font-bold text-[#361c14] transition-transform duration-500 motion-safe:group-hover/pro:-rotate-6 motion-safe:group-focus-within/pro:-rotate-6",
                  SPRING,
                )}>
                  Recommended
                </span>
              )}

              <div className="min-w-0 space-y-3">
                <h3 id={`pricing-plan-${plan}`} className="font-display text-5xl leading-none font-extrabold tracking-[-0.04em]">{row.name}</h3>
                <div aria-live="polite" aria-atomic="true" className="space-y-1">
                  <p className="flex flex-wrap items-baseline gap-x-1.5">
                    <span className="font-display text-[clamp(2.15rem,3.8vw,3.15rem)] leading-none font-extrabold tracking-[-0.045em] tabular-nums">
                      {formatRupees(price)}
                    </span>
                    <span className={cn("text-sm font-medium whitespace-nowrap", muted)}>
                      {plan === "FREE" ? "forever" : "/ month"}
                    </span>
                  </p>
                  {plan !== "FREE" && period === "annual" && (
                    <p className={cn("text-xs font-semibold", muted)}>
                      Billed annually at {formatRupees(price * 12)}
                    </p>
                  )}
                </div>
                <p className={cn("text-sm", muted)}>{row.description}</p>
                <ul className="space-y-1.5 text-sm font-medium">
                  {row.highlights.map((highlight) => (
                    <li key={highlight} className="flex items-start gap-2">
                      <Check aria-hidden className={cn("mt-0.5 size-4 shrink-0", highlighted ? "text-white" : "text-[#6150eb] dark:text-[#b1a6ff]")} />
                      <span>{highlight}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <dl className="mt-6 grid grid-cols-2 gap-x-4 gap-y-4 border-t border-current/15 pt-5 lg:contents">
                {numbers.map((number, index) => (
                  <div key={COLUMNS[index]}>
                    <dt className={cn("mb-1 text-[11px] font-semibold tracking-[0.08em] uppercase lg:sr-only", muted)}>
                      {COLUMNS[index]}
                    </dt>
                    <dd className="font-display text-[clamp(1.9rem,3.2vw,2.8rem)] leading-none font-bold tracking-[-0.04em] tabular-nums">
                      {number}
                      {index === 0 && (
                        <span className={cn("mt-1.5 block font-sans text-xs leading-snug font-medium tracking-normal", muted)}>
                          {formatRupees(perClient)} / client
                        </span>
                      )}
                    </dd>
                  </div>
                ))}
              </dl>

              <div className="mt-6 lg:mt-0 lg:flex lg:justify-end">
                {plan === "FREE" ? (
                  <AccountCta
                    label={button}
                    signedInLabel={button}
                    className={cn(CTA, LIFT, "border border-black/10 bg-white text-[#000000] hover:bg-white/90")}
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
                        ? "bg-white text-[#000000] hover:shadow-lg motion-safe:hover:scale-[1.03]"
                        : "border border-white/35 bg-[#171521] text-white hover:border-white/65 hover:bg-[#292536]",
                    )}
                  >
                    {button}
                  </DialogTrigger>
                )}
              </div>
            </article>
          );
        })}
      </div>

      <p className="mt-6 text-center text-sm text-muted-foreground">
        Prices are in INR. Pro and Agency renew automatically each month or year until you cancel in Settings.
      </p>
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
