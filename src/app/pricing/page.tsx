import type { Metadata } from "next";
import { ArrowRight } from "lucide-react";
import { AccountCta } from "@/components/landing/landing-account";
import { LIFT, NUDGE } from "@/components/landing/hover";
import { PricingCards } from "@/components/landing/pricing-cards";
import { PricingCompare } from "@/components/landing/pricing-compare";
import { PricingFaq } from "@/components/landing/pricing-faq";
import { allPlanLimits, PricingGlow, PricingTrustLine } from "@/components/landing/pricing-notes";
import { SiteFooter, SiteHeader } from "@/components/marketing/site-chrome";
import { getPlanPrices } from "@/lib/plan-prices";
import { cn } from "@/lib/utils";

// Public pricing page: the plan cards, the full comparison and the FAQ. The
// homepage shows the same cards and links here. Prices come from the admin
// panel (Pricing), which refreshes this page when they change.

export const metadata: Metadata = {
  title: "Pricing",
  description:
    "Cue pricing for agencies: start free, then Pro or Agency per workspace. Compare clients, teammates, posts and storage on every plan.",
  alternates: { canonical: "/pricing" },
};

const SALES_EMAIL = "hello@trycue.space";

export default async function PricingPage() {
  const prices = await getPlanPrices();
  const limits = allPlanLimits();

  return (
    <div className="flex min-h-svh flex-col bg-[#fff8f2] dark:bg-[#0d0c13]">
      <SiteHeader />
      <main className="flex-1">
        <section className="relative isolate overflow-hidden px-5 pt-16 pb-20 sm:px-8 sm:pt-24">
          <PricingGlow />
          <div className="mx-auto max-w-[1200px]">
            <div className="mx-auto flex max-w-[760px] flex-col items-center text-center">
              <p className="text-xs font-bold tracking-[0.14em] text-[#5a48f0] uppercase dark:text-[#a397ff]">Pricing</p>
              <h1 className="font-display mt-4 text-[clamp(2.75rem,7.5vw,5.25rem)] leading-[0.98] font-extrabold tracking-[-0.04em]">
                <span className="block">Start free.</span>
                <span className="block text-[#6d5bff] dark:text-[#a397ff]">Grow into Pro.</span>
              </h1>
              <p className="text-muted-foreground mt-6 max-w-[560px] text-[19px] leading-[1.45] text-balance">
                Prices are per workspace. Every plan has every feature; bigger plans let you run more clients,
                teammates and posts.
              </p>
            </div>

            <PricingCards
              limits={limits}
              prices={prices}
              previewCheckout={process.env.NODE_ENV === "development" && !process.env.RAZORPAY_KEY_ID}
              turnstileSiteKey={process.env.TURNSTILE_SITE_KEY}
            />
            <PricingTrustLine />
          </div>
        </section>

        <section aria-labelledby="compare-plans" className="px-5 pb-8 sm:px-8">
          <div className="mx-auto max-w-[1080px] text-center">
            <h2
              id="compare-plans"
              className="font-display text-[clamp(2rem,5vw,3rem)] leading-tight font-extrabold tracking-[-0.03em]"
            >
              Compare plans
            </h2>
            <p className="text-muted-foreground mx-auto mt-3 max-w-[560px] text-[17px] text-balance">
              Every feature is in every plan. Plans differ only in how much you can use.
            </p>
          </div>
          <div className="mt-6">
            <PricingCompare limits={limits} prices={prices} />
          </div>
        </section>

        <section className="px-5 pb-24 sm:px-8">
          <PricingFaq salesEmail={SALES_EMAIL} free={limits.FREE} />
        </section>

        <section className="bg-[#5b4bdb] px-5 py-20 text-center text-white sm:px-8">
          <h2 className="font-display text-[clamp(2rem,5vw,3.25rem)] leading-tight font-extrabold tracking-[-0.03em]">
            Try Cue on real clients, free.
          </h2>
          <p className="mx-auto mt-4 max-w-[520px] text-lg text-white/85">
            No card needed. Upgrade when your roster grows.
          </p>
          <AccountCta
            label={
              <>
                Start for free
                <ArrowRight aria-hidden className={cn("size-[18px]", NUDGE)} />
              </>
            }
            className={cn(
              "group/btn mt-8 inline-flex min-h-12 items-center justify-center gap-2 rounded-full bg-white px-7 text-base font-bold text-[#000000] focus-visible:outline-2 focus-visible:outline-offset-4",
              LIFT,
            )}
          />
        </section>
      </main>
      <SiteFooter />
    </div>
  );
}
