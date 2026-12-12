// Creates (or finds) the four Razorpay plans Cue sells and prints the env
// lines for them. Safe to run again: a plan already made by this script with
// the same price is reused, never duplicated. Plans can't be deleted in
// Razorpay, so a price change makes new ones (and the old ids stop matching:
// assertPlanMatches in src/lib/razorpay.ts refuses them at checkout).
//
// Live keys only work from the VM (IP whitelist), so run it there:
//   node --env-file=/srv/cue/shared/.env scripts/razorpay-plans.mts
// Locally, with test keys:
//   node --env-file=.env.local scripts/razorpay-plans.mts
// Add --dry-run to only look.

// Plain Node (24+ strips the types), so no tsx or path aliases needed on the VM.
// @ts-expect-error TS5097: the explicit .ts extension is what Node needs.
import { cycleRupees, PRICING, STANDARD_PRICES } from "../src/lib/pricing.ts";

const API = "https://api.razorpay.com/v1";
const id = process.env.RAZORPAY_KEY_ID;
const secret = process.env.RAZORPAY_KEY_SECRET;
const dryRun = process.argv.includes("--dry-run");
if (!id || !secret) {
  console.error("Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.");
  process.exit(1);
}
const auth = `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: auth, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${json?.error?.description ?? res.status}`);
  return json;
}

type Plan = { id: string; period: string; interval: number; item: { amount: number; currency: string }; notes: Record<string, string> | unknown[] };

const existing: Plan[] = [];
for (let skip = 0; ; skip += 100) {
  const page = await call("GET", `/plans?count=100&skip=${skip}`);
  existing.push(...page.items);
  if (page.items.length < 100) break;
}

console.log(`Mode: ${id.startsWith("rzp_live_") ? "LIVE" : "test"}${dryRun ? " (dry run)" : ""}`);
const lines: string[] = [];
for (const plan of ["PRO", "AGENCY"] as const) {
  for (const period of ["monthly", "annual"] as const) {
    const key = `${plan}_${period}`;
    // The standard prices; a price set in the admin panel gets its plan from the app.
    const amount = cycleRupees(STANDARD_PRICES, plan, period) * 100;
    const rzPeriod = period === "annual" ? "yearly" : "monthly";
    const found = existing.find(
      (p) =>
        !Array.isArray(p.notes) &&
        p.notes?.cue_plan === key &&
        p.period === rzPeriod &&
        p.interval === 1 &&
        p.item.amount === amount &&
        p.item.currency === "INR",
    );
    let planId = found?.id;
    if (!planId && !dryRun) {
      const created = await call("POST", "/plans", {
        period: rzPeriod,
        interval: 1,
        item: {
          name: `Cue ${PRICING[plan].name} (${period === "annual" ? "yearly" : "monthly"})`,
          amount,
          currency: "INR",
          description: `Cue ${PRICING[plan].name}, one workspace, billed ${period === "annual" ? "yearly" : "monthly"}`,
        },
        notes: { cue_plan: key },
      });
      planId = created.id;
    }
    console.log(`${key}: ₹${amount / 100} ${rzPeriod} -> ${planId ?? "(would create)"}${found ? " (existing)" : ""}`);
    if (planId) lines.push(`RAZORPAY_PLAN_${plan}_${period.toUpperCase()}=${planId}`);
  }
}
console.log("\n" + lines.join("\n"));
