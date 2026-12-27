import { unstable_cache } from "next/cache";
import { log } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { MAX_MONTHLY_PRICE, STANDARD_PRICES, type PaidPricingPlan, type PlanPrices } from "@/lib/pricing";

// The live prices of Pro and Agency, set in the admin panel (Pricing). The
// landing page is static, so they're cached rather than queried per request;
// saving in the admin panel expires PLAN_PRICES_TAG and re-renders the pages.
export const PLAN_PRICES_TAG = "plan-prices";

const PAID: PaidPricingPlan[] = ["PRO", "AGENCY"];

const readPrices = unstable_cache(
  async (): Promise<PlanPrices> => {
    const rows = await prisma.planPrice.findMany();
    const prices = { ...STANDARD_PRICES };
    for (const row of rows) {
      const plan = row.plan as PaidPricingPlan;
      if (PAID.includes(plan) && Number.isInteger(row.monthly) && row.monthly >= 1 && row.monthly <= MAX_MONTHLY_PRICE) {
        prices[plan] = row.monthly;
      }
    }
    return prices;
  },
  ["plan-prices"],
  // The hour is only a backstop; a change in the admin panel applies at once.
  { tags: [PLAN_PRICES_TAG], revalidate: 3600 },
);

/** The live monthly prices. Never throws: any failure (a build without the
 *  database, a missing table) falls back to the standard prices. */
export async function getPlanPrices(): Promise<PlanPrices> {
  try {
    return await readPrices();
  } catch (e) {
    log.error("plan-prices", "could not read, using the standard prices", { err: e });
    return { ...STANDARD_PRICES };
  }
}

/** Uncached, for checkout: the price charged must be the one saved now. */
export async function getPlanPricesFresh(): Promise<PlanPrices> {
  const rows = await prisma.planPrice.findMany();
  const prices = { ...STANDARD_PRICES };
  for (const row of rows) {
    const plan = row.plan as PaidPricingPlan;
    if (PAID.includes(plan)) prices[plan] = row.monthly;
  }
  return prices;
}
