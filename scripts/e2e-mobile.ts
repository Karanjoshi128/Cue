/*
 * Run it with `pnpm test mobile`. By hand, against a local throwaway database
 * whose name starts with cue_t_ and that has the current schema:
 * DATABASE_URL=postgresql://postgres@127.0.0.1:55434/cue_t_mobile npx tsx scripts/e2e-mobile.ts
 * Starts a loopback-only Next dev server on 3491 (or CUE_TEST_APP_PORT), with
 * fake Razorpay and Firebase.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { Plan } from "@prisma/client";

const DB = process.env.DATABASE_URL ?? "";
const PORT = Number(process.env.CUE_TEST_APP_PORT ?? 3491);
const ORIGIN = `http://127.0.0.1:${PORT}`;
if (!/@(127\.0\.0\.1|localhost):\d+\/cue_t_[a-z_]+$/.test(DB) || (process.env.DIRECT_URL && process.env.DIRECT_URL !== DB)) {
  throw new Error("This test requires a local throwaway database named cue_t_...");
}
// Next reads these files by itself. `pnpm test` sets every name in them to
// nothing, and so does the server below, so what they hold is never used.
const envFileNames = [".env", ".env.local", ".env.development", ".env.development.local"]
  .filter((file) => existsSync(file))
  .flatMap((file) => [...readFileSync(file, "utf8").matchAll(/^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=/gm)].map((m) => m[1]));
if (envFileNames.some((name) => process.env[name] === undefined)) {
  throw new Error("There is a local environment file here. Use `pnpm test mobile`, or a checkout without one.");
}

const run = randomUUID();
const admin = `mobile-${run}@test.local`;
const outsider = `buyer-${run}@test.local`;
const scratch = mkdtempSync(join(tmpdir(), "cue-mobile-"));
const hookSecret = randomUUID();
const devices = { live: `live-${run}`, dead: `dead-${run}`, muted: `muted-${run}` };
const visitId = `visit-${run}`;
const visitorHash = `test-visitor-hash-${run}`;
const rawIp = "203.0.113.42";
const rawAgent = "Mozilla/5.0 (test agent)";
const iso = (value: unknown) => typeof value === "string" && /^\d{4}-\d\d-\d\dT.*Z$/.test(value) && Number.isFinite(Date.parse(value));

const MOCK_PROVIDERS = String.raw`
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const root = process.env.CUE_MOBILE_TEST_DIR;
const localFetch = globalThis.fetch;
appendFileSync(join(root, "server-pids"), process.pid + "\n");
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === "api.razorpay.com") {
    const rows = JSON.parse(readFileSync(join(root, "subscriptions"), "utf8"));
    const row = rows[url.pathname.split("/").at(-1)];
    return row ? Response.json(row) : new Response(null, { status: 404 });
  }
  if (url.hostname === "oauth2.googleapis.com") {
    return Response.json({ access_token: "mock-fcm-access", expires_in: 3600 });
  }
  if (url.hostname === "fcm.googleapis.com") {
    const { message } = JSON.parse(init.body);
    if (message.token.startsWith("dead-")) {
      return Response.json({ error: { details: [{ errorCode: "UNREGISTERED" }] } }, { status: 404 });
    }
    const { notification, android, data } = message;
    appendFileSync(join(root, "pushes"), JSON.stringify({ notification, android, data }) + "\n");
    return Response.json({ name: "mock-message" });
  }
  if (url.origin === process.env.CUE_MOBILE_TEST_ORIGIN) return localFetch(input, init);
  throw new Error("Unexpected outbound request from the mobile test server.");
};
`;

async function assertPortFree() {
  const probe = createServer();
  await new Promise<void>((ok, fail) => {
    probe.once("error", fail);
    probe.listen(PORT, "127.0.0.1", () => probe.close((error) => error ? fail(error) : ok()));
  });
}

async function request(path: string, options: { token?: string; method?: string; body?: unknown } = {}) {
  const headers = new Headers();
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  const response = await fetch(`${ORIGIN}/api/mobile/v1/${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(90_000),
  });
  assert.match(response.headers.get("content-type") ?? "", /application\/json/, `${path} response must be JSON`);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  return { status: response.status, body: await response.json(), retryAfter: response.headers.get("retry-after") };
}

function check(name: string, condition: unknown) {
  assert.ok(condition, name);
  console.log(`PASS  ${name}`);
}

async function main() {
  await assertPortFree();
  Object.assign(process.env, {
    DIRECT_URL: DB,
    NEXT_PUBLIC_SUPABASE_URL: "",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "",
    PLATFORM_ADMIN_EMAILS: admin,
  });
  const { prisma } = await import("@/lib/prisma");
  const { dispatch } = await import("@/lib/mobile/router");

  const preload = join(scratch, "providers.mjs");
  writeFileSync(preload, MOCK_PROVIDERS);
  writeFileSync(join(scratch, "server-pids"), "");
  writeFileSync(join(scratch, "pushes"), "");
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });

  const system = Object.fromEntries(["PATH", "SystemRoot", "ComSpec", "TEMP", "TMP", "USERPROFILE", "HOME"]
    .map((key) => [key, process.env[key]]));
  const server = spawn(process.execPath, [
    resolve("node_modules/next/dist/bin/next"), "dev", "--hostname", "127.0.0.1", "--port", String(PORT),
  ], {
    windowsHide: true,
    env: {
      ...system,
      ...Object.fromEntries(envFileNames.map((name) => [name, ""])),
      NODE_ENV: "development",
      NODE_OPTIONS: [resolve("scripts/test/no-network.mjs"), preload].map((file) => `--import=${pathToFileURL(file).href}`).join(" "),
      NEXT_TELEMETRY_DISABLED: "1",
      CUE_NEXT_DIST_DIR: ".next-parity-mobile",
      CUE_MOBILE_TEST_DIR: scratch,
      CUE_MOBILE_TEST_ORIGIN: ORIGIN,
      DATABASE_URL: DB,
      DIRECT_URL: DB,
      PLATFORM_ADMIN_EMAILS: admin,
      TOKEN_ENC_KEY: "0".repeat(64),
      RAZORPAY_KEY_ID: "mobile-test-key",
      RAZORPAY_KEY_SECRET: "mobile-test-value",
      RAZORPAY_WEBHOOK_SECRET: hookSecret,
      FIREBASE_PROJECT_ID: "mobile-test-project",
      FIREBASE_CLIENT_EMAIL: "firebase@test.local",
      FIREBASE_PRIVATE_KEY: privateKey,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  for (const stream of [server.stdout, server.stderr]) {
    stream.on("data", (chunk) => { serverLog = (serverLog + String(chunk)).slice(-16_000); });
  }
  const workspaces: string[] = [];
  const planRefs: string[] = [];
  const subscriptionIds: string[] = [];
  const remote: Record<string, { id: string; status: string; paid_count: number }> = {};
  const readPushes = () => readFileSync(join(scratch, "pushes"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));

  async function subscription(workspaceId: string, plan: Plan, status = "created", amountPaise?: number) {
    const razorpaySubscriptionId = `sub_${randomUUID()}`;
    const razorpayPlanId = `plan_${randomUUID()}`;
    if (amountPaise !== undefined) {
      await prisma.razorpayPlanRef.create({ data: { razorpayPlanId, plan, period: "monthly", amountPaise } });
      planRefs.push(razorpayPlanId);
    }
    const row = await prisma.subscription.create({
      data: { workspaceId, plan, status, razorpaySubscriptionId, razorpayPlanId, period: "monthly", createdByEmail: outsider },
    });
    subscriptionIds.push(row.id);
    return row;
  }

  function setRemote(id: string, status: string, count: number) {
    remote[id] = { id, status, paid_count: count };
    writeFileSync(join(scratch, "subscriptions"), JSON.stringify(remote));
  }

  async function webhook(id: string, event = "charged") {
    const body = JSON.stringify({ event: `subscription.${event}`, payload: { subscription: { entity: { id } } } });
    const response = await fetch(`${ORIGIN}/api/webhooks/razorpay`, {
      method: "POST",
      body,
      headers: { "x-razorpay-signature": createHmac("sha256", hookSecret).update(body).digest("hex") },
      signal: AbortSignal.timeout(90_000),
    });
    assert.equal(response.status, 200, "billing webhook status");
    assert.equal((await response.json()).known, true, "billing webhook found the subscription");
  }

  try {
    for (let tries = 0; ; tries++) {
      assert.equal(server.exitCode, null, "Next exited before the mobile test started");
      try {
        await new Promise<void>((ok, fail) => {
          const socket = createConnection(PORT, "127.0.0.1");
          socket.once("error", fail);
          socket.once("connect", () => { socket.destroy(); ok(); });
        });
        break;
      } catch {
        assert.ok(tries < 60, `Next did not start on port ${PORT}`);
        await delay(500);
      }
    }

    const ws = await prisma.workspace.create({ data: { name: `Mobile QA ${run}`, plan: "FREE" } });
    workspaces.push(ws.id);
    const user = await prisma.user.create({ data: { email: outsider, workspaceId: ws.id, role: "ADMIN" } });
    await prisma.membership.create({ data: { userId: user.id, workspaceId: ws.id, role: "ADMIN" } });
    const client = await prisma.client.create({ data: { workspaceId: ws.id, name: "Mobile QA client" } });
    const account = await prisma.socialAccount.create({
      data: { clientId: client.id, platform: "LINKEDIN", displayName: "QA", externalId: run, accessToken: "fixture" },
    });
    const post = await prisma.post.create({
      data: { authorId: user.id, clientId: client.id, body: "Failed test post", status: "FAILED", scheduledAt: new Date(0) },
    });
    const target = await prisma.postTarget.create({
      data: { postId: post.id, accountId: account.id, platform: account.platform, status: "FAILED" },
    });

    const start = (email: string) => request("auth/start", { method: "POST", body: { email } });
    const verify = (email: string) => request("auth/verify", { method: "POST", body: { email, code: "000000", deviceName: "Test Android" } });
    const started = await start(admin);
    check("OTP start gives every address the same generic 200", started.status === 200
      && JSON.stringify(started) === JSON.stringify(await start(outsider)));
    check("non-admin OTP verification refused", (await verify(outsider)).status === 401);
    const signedIn = await verify(admin);
    const token: string = signedIn.body.token;
    check("dev OTP creates a 32-byte bearer with a 60-day expiry", signedIn.status === 200 && signedIn.body.email === admin
      && Buffer.from(token, "base64url").length === 32 && Date.parse(signedIn.body.expiresAt) > Date.now() + 59 * 86_400_000);
    const session = await prisma.mobileSession.findUniqueOrThrow({
      where: { tokenHash: createHash("sha256").update(token).digest("hex") },
    });
    const auth = { token };
    check("bad bearer returns 401", (await request("me", { token: "a".repeat(43) })).status === 401);
    check("unknown path returns 404", (await request("unknown", auth)).status === 404);
    check("permanent workspace deletion has no mobile route", (await request(`workspaces/${ws.id}/delete-now`, {
      ...auth, method: "POST", body: {},
    })).status === 404);

    const nodeEnv = process.env.NODE_ENV;
    try {
      Object.assign(process.env, { NODE_ENV: "production" });
      const production = await dispatch(new Request(`${ORIGIN}/api/mobile/v1/auth/verify`, {
        method: "POST",
        body: JSON.stringify({ email: admin, code: "000000", deviceName: "Production-mode check" }),
      }), ["auth", "verify"]);
      check("production rejects the unconfigured dev OTP", production.status === 401);
    } finally {
      if (nodeEnv === undefined) Reflect.deleteProperty(process.env, "NODE_ENV");
      else Object.assign(process.env, { NODE_ENV: nodeEnv });
    }
    process.env.PLATFORM_ADMIN_EMAILS = "";
    const denied = await dispatch(new Request(`${ORIGIN}/api/mobile/v1/me`, {
      headers: { authorization: `Bearer ${token}` },
    }), ["me"]);
    check("removing an admin from the allowlist rejects an existing bearer", denied.status === 401);
    process.env.PLATFORM_ADMIN_EMAILS = admin;

    await Promise.all(Array.from({ length: 7 }, () => verify(outsider)));
    const limited = await verify(outsider);
    const wait = Number(limited.retryAfter);
    check("OTP verification is rate limited per IP and email, and says how long",
      limited.status === 429 && wait > 0 && wait <= 900 && limited.body.message === `Too many attempts. Try again in ${Math.ceil(wait / 60)} min.`);
    const expired = await verify(admin);
    const expiredWhere = { tokenHash: createHash("sha256").update(expired.body.token).digest("hex") };
    await prisma.mobileSession.update({ where: expiredWhere, data: { expiresAt: new Date(0) } });
    check("expired sessions cannot use the bearer", (await request("me", { token: expired.body.token })).status === 401);
    await prisma.mobileSession.delete({ where: expiredWhere });

    const dashboard = await request("dashboard", auth);
    check("dashboard loads live admin data", dashboard.status === 200 && Object.keys(dashboard.body).length > 0);
    const listed = await request(`workspaces?q=${run}`, auth);
    check("workspace filtering returns the fixture", listed.status === 200
      && listed.body.rows.some((row: { id: string }) => row.id === ws.id));
    const detail = await request(`workspaces/${ws.id}`, auth);
    check("workspace detail includes members, limits, notes, timeline and billing", detail.status === 200
      && detail.body.users[0].email === outsider && detail.body.limits.clients === 2
      && Array.isArray(detail.body.notes) && Array.isArray(detail.body.timeline) && detail.body.subscription === null);
    const posts = await request("posts?tab=failed", auth);
    check("failed posts return the fixture", posts.status === 200
      && posts.body.rows.some((row: { id: string }) => row.id === target.id));
    for (const path of ["search?q=Mobile", "users", "accounts", "api-keys", "audit", "platform", "pricing"]) {
      check(`GET ${path} returns data`, (await request(path, auth)).status === 200);
    }

    const reportSub = await subscription(ws.id, "PRO", "pending");
    const startedAt = new Date(Date.now() - 30_000);
    await prisma.siteVisit.create({ data: {
      id: visitId, key: `tab-${run}`, visitorHash, startedAt, lastSeenAt: new Date(),
      landingPath: "/", exitPath: "/pricing", currentPath: "/pricing", pageviews: 2, engagedSeconds: 27,
      source: rawIp, medium: "referral", referrer: `${rawIp}/story`, campaign: rawAgent,
      country: "IN", deviceType: "mobile", os: "Android", browser: "Chrome",
      pageViews: { create: [
        { id: `page-1-${run}`, path: "/", seconds: 10, createdAt: startedAt },
        { id: `page-2-${run}`, path: "/pricing", seconds: 17, createdAt: new Date(+startedAt + 10_000) },
      ] },
    } });
    const outsiderToken = randomUUID();
    await prisma.mobileSession.create({ data: {
      tokenHash: createHash("sha256").update(outsiderToken).digest("hex"), email: outsider, deviceName: "Non-admin QA",
      verifiedAt: new Date(), expiresAt: new Date(Date.now() + 60_000),
    } });
    const visitPath = `analytics/visits/${visitId}`;
    const subscriptionPath = "billing/subscriptions?group=at-risk&page=1";
    const analyticsPath = "analytics?range=7d&page=1";
    for (const path of ["billing", subscriptionPath, analyticsPath, "analytics/live", visitPath, "system"]) {
      check(`GET ${path.replace(visitId, ":id")} requires an admin bearer`,
        (await request(path)).status === 401 && (await request(path, { token: outsiderToken })).status === 401);
    }
    const billing = await request("billing", auth);
    check("Billing returns financial totals and attention lists", billing.status === 200 && iso(billing.body.monthStart)
      && typeof billing.body.mrrPaise === "number" && billing.body.arrPaise === 12 * billing.body.mrrPaise
      && Array.isArray(billing.body.abandoned) && billing.body.mix.length === 4
      && billing.body.atRisk.some((row: { id: string }) => row.id === reportSub.id));
    const subscriptions = await request(subscriptionPath, auth);
    check("Billing subscriptions return paged rows, group counts, and web status tones", subscriptions.status === 200
      && subscriptions.body.page === 1 && subscriptions.body.groups.length === 4 && subscriptions.body.counts["at-risk"] > 0
      && subscriptions.body.rows.some((row: { id: string; statusDisplay: { tone: string }; createdAt: string }) =>
        row.id === reportSub.id && row.statusDisplay.tone === "warn" && iso(row.createdAt)));
    const analytics = await request(analyticsPath, auth);
    check("Analytics returns range totals, trends, breakdowns and ISO-dated visits", analytics.status === 200
      && analytics.body.days.length === 7 && analytics.body.trend.visits.length === 7 && analytics.body.now.visitors > 0
      && typeof analytics.body.avgPageSeconds === "number" && analytics.body.topPages.length > 0
      && analytics.body.recent.rows.some((row: { id: string; startedAt: string }) => row.id === visitId && iso(row.startedAt)));
    const live = await request("analytics/live", auth);
    check("Live analytics includes the fixture's active visit", live.status === 200
      && live.body.visits.some((row: { id: string; lastSeenAt: string }) => row.id === visitId && iso(row.lastSeenAt)));
    const visit = await request(visitPath, auth);
    check("Visit detail returns the ordered timeline and coarse device labels", visit.status === 200 && iso(visit.body.startedAt)
      && visit.body.browser === "Chrome" && visit.body.pageViews.length === 2
      && visit.body.pageViews[1].seconds === 17 && visit.body.pageViews[1].path === "/pricing" && iso(visit.body.pageViews[1].createdAt));
    const analyticsPayload = JSON.stringify([analytics.body, live.body, visit.body]);
    check("Analytics responses omit visitor identity and redact IPs and user agents in attribution", ![
      "visitorHash", visitorHash, '"userAgent"', rawAgent, rawIp, `tab-${run}`,
    ].some((value) => analyticsPayload.includes(value)));
    const systemReport = await request("system", auth);
    check("System returns job, disk, release, database and failure data", systemReport.status === 200
      && iso(systemReport.body.now) && systemReport.body.jobs.length >= 5
      && "commit" in systemReport.body.server.release && "mediaDisk" in systemReport.body
      && typeof systemReport.body.rootDisk.totalBytes === "number" && typeof systemReport.body.database.sizeBytes === "number"
      && typeof systemReport.body.failures.failedTargets === "number");
    for (const [path, status] of [
      ["billing/subscriptions?group=bogus", 400], ["billing/subscriptions?page=0", 400],
      ["analytics?range=bogus", 400], ["analytics?range=constructor", 400], ["analytics?page=1.5", 400],
      [`analytics/visits/${"a".repeat(101)}`, 400], ["analytics/visits/missing", 404],
    ] as const) {
      check(`Invalid report input returns ${status} (${path.replace(/a{101}/, ":oversize-id")})`,
        (await request(path, auth)).status === status);
    }

    const note = await request(`workspaces/${ws.id}/notes`, { ...auth, method: "POST", body: { text: "Mobile QA note" } });
    check("mobile action runs with the admin's audit identity", note.status === 200
      && await prisma.adminAuditLog.count({ where: { actorEmail: admin, workspaceId: ws.id, action: "workspace.note" } }) === 1);

    await prisma.mobileSession.update({
      where: { id: session.id },
      data: { verifiedAt: new Date(Date.now() - 16 * 60_000), expiresAt: new Date(Date.now() + 29 * 86_400_000) },
    });
    const me = await request("me", auth);
    check("session renews within 30 days without refreshing sudo", me.status === 200 && me.body.recent === false
      && Date.parse(me.body.expiresAt) > Date.now() + 59 * 86_400_000);
    const scheduleOptions = { ...auth, method: "POST", body: { confirmName: ws.name, reason: "Mobile QA" } };
    check("stale session is refused for deletion and pricing", (await request(`workspaces/${ws.id}/schedule-deletion`, scheduleOptions)).status === 403
      && (await request("pricing", { ...auth, method: "PATCH", body: { PRO: 1, AGENCY: 1 } })).status === 403);
    check("OTP reverification unlocks schedule and restore",
      (await request("auth/reverify", { ...auth, method: "POST", body: { code: "000000" } })).status === 200
      && (await request(`workspaces/${ws.id}/schedule-deletion`, scheduleOptions)).status === 200
      && (await request(`workspaces/${ws.id}/restore`, { ...auth, method: "POST" })).status === 200);

    for (const deviceToken of Object.values(devices)) {
      const result = await request("devices", { ...auth, method: "POST", body: { token: deviceToken, platform: "android" } });
      assert.equal(result.status, 200, "device registration");
    }
    check("device preference can be switched off", (await request("devices", {
      ...auth, method: "PATCH", body: { token: devices.muted, notifySubscriptions: false },
    })).body.notifySubscriptions === false);
    check("test push uses the authenticated device", (await request("devices/test", {
      ...auth, method: "POST", body: { token: devices.live },
    })).body.sent === 1);

    const free = await subscription(ws.id, "FREE");
    const internal = await subscription(ws.id, "UNLIMITED");
    const pro = await subscription(ws.id, "PRO", "created", 179900);
    const agency = await subscription(ws.id, "AGENCY");
    const legacy = await subscription(ws.id, "AGENCY", "active");
    setRemote(pro.razorpaySubscriptionId, "authenticated", 0);
    await webhook(pro.razorpaySubscriptionId, "authenticated");
    check("authorization without a paid cycle leaves the purchase unclaimed",
      (await prisma.subscription.findUniqueOrThrow({ where: { id: pro.id } })).purchaseNotifiedAt === null);
    setRemote(pro.razorpaySubscriptionId, "active", 1);
    await Promise.all([webhook(pro.razorpaySubscriptionId), webhook(pro.razorpaySubscriptionId)]);
    for (let tries = 0; ; tries++) {
      const dead = await prisma.adminDevice.findUnique({ where: { token: devices.dead } });
      if (!dead && readPushes().some((push) => push.data.type === "subscription")) break;
      assert.ok(tries < 80, "waiting for the post-response purchase notification");
      await delay(100);
    }
    check("purchase claim recorded and an unregistered FCM token removed", !!(await prisma.subscription.findUniqueOrThrow({
      where: { id: pro.id },
    })).purchaseNotifiedAt && !(await prisma.adminDevice.findUnique({ where: { token: devices.dead } })));

    setRemote(pro.razorpaySubscriptionId, "active", 2);
    setRemote(legacy.razorpaySubscriptionId, "active", 2);
    setRemote(free.razorpaySubscriptionId, "active", 1);
    setRemote(internal.razorpaySubscriptionId, "active", 1);
    for (const row of [pro, legacy, free, internal]) await webhook(row.razorpaySubscriptionId);
    setRemote(legacy.razorpaySubscriptionId, "cancelled", 1);
    await webhook(legacy.razorpaySubscriptionId, "cancelled");
    const purchases = readPushes().filter((push) => push.data.type === "subscription");
    check("concurrent first charge sends one correctly priced push; Free, Unlimited, renewals and cancellation send none",
      purchases.length === 1 && purchases[0].notification.title === "New Pro subscription · ₹1,799/mo"
      && purchases[0].notification.body.includes(outsider) && purchases[0].data.workspaceId === ws.id
      && purchases[0].android.notification.channel_id === "subscriptions"
      && await prisma.subscription.count({ where: { id: { in: [free.id, internal.id, legacy.id] }, purchaseNotifiedAt: { not: null } } }) === 0);

    setRemote(agency.razorpaySubscriptionId, "active", 0);
    await webhook(agency.razorpaySubscriptionId, "activated");
    check("activation without a charge leaves the purchase unclaimed",
      (await prisma.subscription.findUniqueOrThrow({ where: { id: agency.id } })).purchaseNotifiedAt === null);
    setRemote(agency.razorpaySubscriptionId, "active", 1);
    await webhook(agency.razorpaySubscriptionId);
    for (let tries = 0; !readPushes().some((push) => push.notification.title === "New Agency subscription · ₹4,999/mo"); tries++) {
      assert.ok(tries < 80, "waiting for the first Agency charge push");
      await delay(100);
    }
    check("a first charge after activation pushes with the standard price", readPushes().filter((push) => push.data.type === "subscription").length === 2);

    const other = await verify(admin);
    check("account sessions identify this device", (await request("account/sessions", auth)).body.sessions
      .filter((row: { current: boolean }) => row.current).length === 1);
    check("sign out others revokes the other bearer",
      (await request("account/sign-out-others", { ...auth, method: "POST" })).body.count === 1
      && (await request("me", { token: other.body.token })).status === 401);
    check("logout revokes the session and cascades device removal",
      (await request("auth/logout", { ...auth, method: "POST" })).status === 200
      && (await request("me", auth)).status === 401 && await prisma.adminDevice.count({ where: { sessionId: session.id } }) === 0);
  } catch (error) {
    // Print framework diagnostics for corrupt dependencies without printing API responses or credentials.
    console.error(serverLog.replace(/Bearer [\w.-]+/gi, "Bearer [redacted]"));
    throw error;
  } finally {
    const pids = readFileSync(join(scratch, "server-pids"), "utf8").trim().split("\n").reverse();
    for (const pid of new Set(pids.map(Number).filter((pid) => Number.isInteger(pid) && pid > 0))) {
      try { process.kill(pid); } catch { /* already stopped */ }
    }
    if (server.exitCode === null) server.kill();
    await prisma.mobileSession.deleteMany({ where: { email: { in: [admin, outsider] } } });
    await prisma.siteVisit.deleteMany({ where: { id: visitId } });
    await prisma.adminAuditLog.deleteMany({ where: { workspaceId: { in: workspaces } } });
    await prisma.subscription.deleteMany({ where: { id: { in: subscriptionIds } } });
    await prisma.razorpayPlanRef.deleteMany({ where: { razorpayPlanId: { in: planRefs } } });
    await prisma.client.deleteMany({ where: { workspaceId: { in: workspaces } } });
    await prisma.user.deleteMany({ where: { email: outsider } });
    await prisma.workspace.deleteMany({ where: { id: { in: workspaces } } });
    await prisma.$disconnect();
  }
}

main().then(() => process.exit(), (error: unknown) => {
  console.error(error instanceof Error ? error.message : "Mobile integration checks failed.");
  process.exit(1);
});
