/*
 * Razorpay billing (src/lib/razorpay.ts, src/lib/billing.ts and the webhook
 * route) against a THROWAWAY local Postgres and a fake Razorpay API (fetch is
 * replaced; nothing leaves the machine). It refuses any database that isn't
 * local with "test" in its name:
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:55434/cue_test \
 *   npx tsx scripts/e2e-billing.ts
 * Push the schema to that database first (prisma db push with a copy of
 * schema.prisma that has the local URL in place of env("DATABASE_URL")).
 */
import crypto from "node:crypto";
import type { Plan } from "@prisma/client";

const DB = process.env.DATABASE_URL ?? "";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(DB) || !/test/.test(DB.split("/").pop() ?? "")) {
  throw new Error("Refusing: needs a local test database (see the top of this file).");
}

// Test-only credentials, set before the modules under test read them.
const SECRET = "test_secret_billing";
const WEBHOOK_SECRET = "test_webhook_secret";
Object.assign(process.env, {
  RAZORPAY_KEY_ID: "rzp_test_billing",
  RAZORPAY_KEY_SECRET: SECRET,
  RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
});

// --- Fake Razorpay API ------------------------------------------------------
type FakeSub = { id: string; plan_id: string; status: string; current_start: number | null; current_end: number | null; notes: Record<string, string> };
const plans: Record<string, { period: string; amount: number }> = {
  plan_pro_m: { period: "monthly", amount: 149900 },
  plan_pro_y: { period: "yearly", amount: 1438800 },
  plan_agency_m: { period: "monthly", amount: 499900 },
  plan_agency_y: { period: "yearly", amount: 4798800 },
  plan_wrong: { period: "monthly", amount: 100 },
};
const subs = new Map<string, FakeSub>();
const calls: string[] = [];
let failNext = false;
let seq = 0;
const RUN = Date.now().toString(36);

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname !== "api.razorpay.com") throw new Error(`Unexpected fetch to ${url.hostname}`);
  const method = init?.method ?? "GET";
  const path = url.pathname.replace("/v1", "");
  calls.push(`${method} ${path}`);
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const auth = (init?.headers as Record<string, string>)?.Authorization ?? "";
  if (auth !== `Basic ${Buffer.from(`rzp_test_billing:${SECRET}`).toString("base64")}`) {
    return json(401, { error: { description: "Authentication failed" } });
  }
  if (failNext) {
    failNext = false;
    return json(502, { error: { description: "Gateway down" } });
  }
  let m: RegExpMatchArray | null;
  if (method === "GET" && (m = path.match(/^\/plans\/(\w+)$/))) {
    const p = plans[m[1]];
    if (!p) return json(400, { error: { description: "The id provided does not exist" } });
    return json(200, { id: m[1], period: p.period, interval: 1, item: { amount: p.amount, currency: "INR", name: "x" } });
  }
  if (method === "POST" && path === "/plans") {
    const body = JSON.parse(String(init?.body));
    const id = `plan_made_${++seq}`;
    plans[id] = { period: body.period, amount: body.item.amount };
    return json(200, { id, period: body.period, interval: body.interval, item: { ...body.item } });
  }
  if (method === "POST" && path === "/subscriptions") {
    const body = JSON.parse(String(init?.body));
    const s: FakeSub = { id: `sub_${RUN}_${++seq}`, plan_id: body.plan_id, status: "created", current_start: null, current_end: null, notes: body.notes };
    subs.set(s.id, s);
    return json(200, s);
  }
  if (method === "GET" && (m = path.match(/^\/subscriptions\/(\w+)$/))) {
    const s = subs.get(m[1]);
    return s ? json(200, s) : json(400, { error: { description: "The id provided does not exist" } });
  }
  if (method === "POST" && (m = path.match(/^\/subscriptions\/(\w+)\/cancel$/))) {
    const s = subs.get(m[1]);
    if (!s) return json(400, { error: { description: "The id provided does not exist" } });
    const body = JSON.parse(String(init?.body));
    if (!body.cancel_at_cycle_end) s.status = "cancelled";
    return json(200, s);
  }
  return json(404, { error: { description: `No fake for ${method} ${path}` } });
}) as typeof fetch;

let failures = 0;
function check(name: string, cond: boolean, extra?: unknown) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond || extra === undefined ? "" : "  " + JSON.stringify(extra)}`);
  if (!cond) failures++;
}

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const rz = await import("@/lib/razorpay");
  const billing = await import("@/lib/billing");
  const { purgeWorkspace } = await import("@/lib/workspace-deletion");
  const { POST } = await import("@/app/api/webhooks/razorpay/route");
  const { NextRequest } = await import("next/server");

  const TAG = `billing-${Date.now()}`;
  async function workspace(plan: Plan) {
    const ws = await prisma.workspace.create({ data: { name: `${TAG} ${plan}`, plan } });
    const u = await prisma.user.create({ data: { email: `${ws.id}@test.local`, role: "ADMIN", workspaceId: ws.id } });
    await prisma.membership.create({ data: { userId: u.id, workspaceId: ws.id, role: "ADMIN" } });
    return ws;
  }
  /** What startCheckout does: a Razorpay subscription and its row. */
  async function subscribe(workspaceId: string, plan: "PRO" | "AGENCY", planId: string) {
    const s = await rz.createSubscription({ planId, totalCount: 120, notes: { workspaceId } });
    await prisma.subscription.create({
      data: { workspaceId, razorpaySubscriptionId: s.id, razorpayPlanId: planId, plan, period: "monthly", status: s.status, createdByEmail: "a@test.local" },
    });
    return s.id;
  }
  const planOf = async (id: string) => (await prisma.workspace.findUniqueOrThrow({ where: { id } })).plan;
  const audits = (id: string) => prisma.adminAuditLog.count({ where: { workspaceId: id, actorEmail: billing.BILLING_ACTOR } });
  const set = (id: string, status: string, end?: number) => {
    const s = subs.get(id)!;
    s.status = status;
    if (end) {
      s.current_start = end - 30 * 86400;
      s.current_end = end;
    }
  };

  // --- Prices and configuration ------------------------------------------
  const { STANDARD_PRICES: STD, annualPerMonth } = await import("@/lib/pricing");
  check("Pro monthly is ₹1,499 a cycle", rz.cycleAmountPaise(STD, "PRO", "monthly") === 149900);
  check("Pro annual is ₹14,388 a cycle", rz.cycleAmountPaise(STD, "PRO", "annual") === 1438800);
  check("Agency monthly is ₹4,999 a cycle", rz.cycleAmountPaise(STD, "AGENCY", "monthly") === 499900);
  check("Agency annual is ₹47,988 a cycle", rz.cycleAmountPaise(STD, "AGENCY", "annual") === 4798800);
  check("annual is 20% off, never below ₹1", annualPerMonth(1499) === 1199 && annualPerMonth(4999) === 3999 && annualPerMonth(1) === 1);
  check("₹1 Pro: ₹1 a month, ₹12 a year", rz.cycleAmountPaise({ ...STD, PRO: 1 }, "PRO", "monthly") === 100 && rz.cycleAmountPaise({ ...STD, PRO: 1 }, "PRO", "annual") === 1200);
  check("payments off until all four plan ids are set", !rz.paymentsConfigured());
  Object.assign(process.env, {
    RAZORPAY_PLAN_PRO_MONTHLY: "plan_pro_m",
    RAZORPAY_PLAN_PRO_ANNUAL: "plan_pro_y",
    RAZORPAY_PLAN_AGENCY_MONTHLY: "plan_agency_m",
    RAZORPAY_PLAN_AGENCY_ANNUAL: "plan_agency_y",
  });
  check("payments on with keys and four plan ids", rz.paymentsConfigured());

  await rz.assertPlanMatches("PRO", "monthly", "plan_pro_m", 149900).then(
    () => check("matching plan accepted", true),
    (e) => check("matching plan accepted", false, String(e)),
  );
  await rz.assertPlanMatches("PRO", "monthly", "plan_wrong", 149900).then(
    () => check("plan with the wrong price refused", false),
    () => check("plan with the wrong price refused", true),
  );
  await rz.assertPlanMatches("PRO", "monthly", "plan_pro_y", 149900).then(
    () => check("plan with the wrong cycle refused", false),
    () => check("plan with the wrong cycle refused", true),
  );

  // --- Plans for prices set in the admin panel ----------------------------
  await prisma.razorpayPlanRef.deleteMany({});
  const posts = () => calls.filter((c) => c === "POST /plans").length;
  check("standard price sells on the env plan", (await rz.checkoutPlanId(STD, "PRO", "monthly")) === "plan_pro_m");
  check("standard annual sells on the env plan", (await rz.checkoutPlanId(STD, "PRO", "annual")) === "plan_pro_y");
  check("no plan made for the standard price", posts() === 0);
  const oneRupee = { ...STD, PRO: 1 };
  const m1 = await rz.checkoutPlanId(oneRupee, "PRO", "monthly");
  const y1 = await rz.checkoutPlanId(oneRupee, "PRO", "annual");
  check("₹1 makes a new monthly plan at 100 paise", m1 !== "plan_pro_m" && plans[m1]?.amount === 100 && plans[m1]?.period === "monthly", plans[m1]);
  check("₹1 makes a new yearly plan at 1200 paise", plans[y1]?.amount === 1200 && plans[y1]?.period === "yearly", plans[y1]);
  check("two plans made", posts() === 2, posts());
  check("₹1 again reuses its plan", (await rz.checkoutPlanId(oneRupee, "PRO", "monthly")) === m1 && posts() === 2);
  check("back to standard reuses the env plan", (await rz.checkoutPlanId(STD, "PRO", "monthly")) === "plan_pro_m" && posts() === 2);
  check("Agency untouched by Pro's price", (await rz.checkoutPlanId(oneRupee, "AGENCY", "monthly")) === "plan_agency_m");
  check("plans remembered", (await prisma.razorpayPlanRef.count()) === 5, await prisma.razorpayPlanRef.count());
  const both = await Promise.all([rz.checkoutPlanId({ ...STD, PRO: 7 }, "PRO", "monthly"), rz.checkoutPlanId({ ...STD, PRO: 7 }, "PRO", "monthly")]);
  check("two checkouts at once agree on one plan", both[0] === both[1], both);
  failNext = true;
  await rz.checkoutPlanId({ ...STD, PRO: 9 }, "PRO", "monthly").then(
    () => check("Razorpay down: no plan id", false),
    () => check("Razorpay down: no plan id", true),
  );
  check("nothing remembered when Razorpay fails", !(await prisma.razorpayPlanRef.findFirst({ where: { amountPaise: 900 } })));

  // --- Signatures --------------------------------------------------------
  const sig = crypto.createHmac("sha256", SECRET).update("pay_1|sub_1").digest("hex");
  check("checkout signature accepted", rz.verifyCheckoutSignature("pay_1", "sub_1", sig));
  check("checkout signature for another subscription refused", !rz.verifyCheckoutSignature("pay_1", "sub_2", sig));
  check("checkout signature of other length refused", !rz.verifyCheckoutSignature("pay_1", "sub_1", "abc"));
  const body = '{"event":"x"}';
  const wsig = crypto.createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");
  check("webhook signature accepted", rz.verifyWebhookSignature(body, wsig));
  check("webhook signature on a changed body refused", !rz.verifyWebhookSignature(body + " ", wsig));
  check("missing webhook signature refused", !rz.verifyWebhookSignature(body, null));

  // --- The plan follows the subscription ---------------------------------
  const a = await workspace("FREE");
  const subA = await subscribe(a.id, "PRO", "plan_pro_m");
  await billing.syncSubscription(subA);
  check("created (not yet paid) leaves Free", (await planOf(a.id)) === "FREE");
  const end = Math.floor(Date.now() / 1000) + 30 * 86400;
  set(subA, "authenticated", end);
  await billing.syncSubscription(subA);
  check("authenticated moves to Pro", (await planOf(a.id)) === "PRO");
  check("one audit row, actor razorpay", (await audits(a.id)) === 1);
  const row = await prisma.subscription.findUniqueOrThrow({ where: { razorpaySubscriptionId: subA } });
  check("renewal date copied", row.currentEnd?.getTime() === end * 1000, row.currentEnd);
  set(subA, "active");
  await billing.syncSubscription(subA);
  await billing.syncSubscription(subA);
  check("active again: still Pro, no new audit rows", (await planOf(a.id)) === "PRO" && (await audits(a.id)) === 1);
  set(subA, "pending");
  await billing.syncSubscription(subA);
  check("pending (renewal retrying) keeps Pro", (await planOf(a.id)) === "PRO");
  check("currentSubscription finds it", (await billing.currentSubscription(a.id))?.razorpaySubscriptionId === subA);
  set(subA, "halted");
  await billing.syncSubscription(subA);
  check("halted drops to Free", (await planOf(a.id)) === "FREE" && (await audits(a.id)) === 2);
  check("no current subscription after it ends", (await billing.currentSubscription(a.id)) === null);

  // --- Plans set by Cue staff are left alone ----------------------------
  const u = await workspace("UNLIMITED");
  const subU = await subscribe(u.id, "PRO", "plan_pro_m");
  set(subU, "active");
  await billing.syncSubscription(subU);
  check("Unlimited (internal) never touched by billing", (await planOf(u.id)) === "UNLIMITED");

  const g = await workspace("PRO");
  await billing.applyBilledPlan(g.id, "test");
  check("Pro with no subscriptions (grandfathered) stays Pro", (await planOf(g.id)) === "PRO");
  const subG = await subscribe(g.id, "AGENCY", "plan_agency_m");
  await billing.syncSubscription(subG);
  check("abandoned checkout leaves grandfathered Pro alone", (await planOf(g.id)) === "PRO");
  set(subG, "expired");
  await billing.syncSubscription(subG);
  check("an expired checkout for another plan doesn't drop it to Free", (await planOf(g.id)) === "PRO");

  const s = await workspace("FREE");
  const subS = await subscribe(s.id, "PRO", "plan_pro_m");
  set(subS, "active");
  await billing.syncSubscription(subS);
  await prisma.workspace.update({ where: { id: s.id }, data: { plan: "AGENCY" } }); // staff upgrade
  set(subS, "cancelled");
  await billing.syncSubscription(subS);
  check("staff-set Agency survives the Pro subscription ending", (await planOf(s.id)) === "AGENCY");

  // --- Webhook route -----------------------------------------------------
  const w = await workspace("FREE");
  const subW = await subscribe(w.id, "AGENCY", "plan_agency_y");
  const hook = (payload: unknown, signature?: string) => {
    const raw = JSON.stringify(payload);
    const signed = signature ?? crypto.createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex");
    return POST(new NextRequest("http://localhost/api/webhooks/razorpay", {
      method: "POST",
      body: raw,
      headers: { "x-razorpay-signature": signed, "content-type": "application/json" },
    }));
  };
  const event = (name: string, id: string) => ({ event: name, payload: { subscription: { entity: { id, status: "ignored" } } } });
  check("webhook with a bad signature → 401", (await hook(event("subscription.activated", subW), "00")).status === 401);
  check("plan unchanged after the bad webhook", (await planOf(w.id)) === "FREE");
  set(subW, "active");
  let res = await hook(event("subscription.activated", subW));
  check("signed webhook → 200", res.status === 200);
  check("webhook re-reads Razorpay: Agency", (await planOf(w.id)) === "AGENCY");
  res = await hook(event("subscription.charged", subW));
  check("duplicate event changes nothing", res.status === 200 && (await audits(w.id)) === 1);
  res = await hook(event("subscription.activated", "sub_unknown"));
  check("unknown subscription → 200, ignored", res.status === 200 && (await res.json()).known === false);
  res = await hook({ event: "payment.captured", payload: {} });
  check("non-subscription event → 200, ignored", res.status === 200 && (await res.json()).ignored === true);
  failNext = true;
  res = await hook(event("subscription.halted", subW));
  check("Razorpay unreachable → 500 so it retries", res.status === 500);
  check("plan kept when the read failed", (await planOf(w.id)) === "AGENCY");

  // --- Deleting a workspace stops its billing ---------------------------
  failNext = true;
  await purgeWorkspace(w.id).then(
    () => check("purge refused when Razorpay can't cancel", false),
    () => check("purge refused when Razorpay can't cancel", true),
  );
  check("workspace kept after the refused purge", !!(await prisma.workspace.findUnique({ where: { id: w.id } })));
  const before = calls.length;
  await purgeWorkspace(w.id);
  check("purge cancels the subscription at once", calls.slice(before).includes(`POST /subscriptions/${subW}/cancel`) && subs.get(subW)!.status === "cancelled");
  check("workspace and its subscription rows gone", !(await prisma.workspace.findUnique({ where: { id: w.id } })) && (await prisma.subscription.count({ where: { workspaceId: w.id } })) === 0);

  // Clean up this run's rows.
  for (const id of [a.id, u.id, g.id, s.id]) await purgeWorkspace(id).catch(() => {});
  await prisma.$disconnect();
  console.log(failures ? `\n${failures} FAILED` : "\nAll billing checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
