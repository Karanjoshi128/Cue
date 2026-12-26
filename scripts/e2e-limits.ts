/*
 * Request limits (src/lib/rate-limit.ts): the counting itself, and what the
 * API, the connector and its sign-in answer when a limit is used up. Calls the
 * route handlers directly, against a THROWAWAY local Postgres:
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:55432/cue_test \
 *   TOKEN_ENC_KEY=<64 hex> npx tsx scripts/e2e-limits.ts
 * The clock is moved by hand, so nothing here waits. The limits on approval
 * codes are in e2e-approvals.ts, the ones on the admin app in e2e-mobile.ts.
 */
import "next/dist/server/node-environment-baseline"; // first: next/headers needs what it sets
import { readdirSync, readFileSync } from "fs";
import { unstable_doesMiddlewareMatch as proxyRunsFor } from "next/experimental/testing/server";
import { prisma } from "@/lib/prisma";
import { encrypt } from "@/lib/crypto";
import { generateApiKey, hashApiKey } from "@/lib/api";
import { clientIp, MAX_CALLERS, resetRateLimits, takeLimit, type LimitName } from "@/lib/rate-limit";
import { GET as listClients } from "@/app/api/v1/clients/route";
import { POST as presign } from "@/app/api/v1/media/presign/route";
import { GET as listPosts, POST as createPost } from "@/app/api/v1/posts/route";
import { GET as getPost } from "@/app/api/v1/posts/[id]/route";
import { POST as mcp } from "@/app/api/mcp/route";
import { POST as register } from "@/app/api/oauth/register/route";
import { POST as token } from "@/app/api/oauth/token/route";
import { POST as track } from "@/app/api/track/route";
import { config as proxyConfig } from "@/proxy";

let passed = 0;
let failed = 0;
function check(name: string, cond: unknown, extra?: unknown) {
  if (cond) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}`, extra ?? "");
  }
}

const realNow = Date.now;
let ahead = 0;
Date.now = () => realNow() + ahead;
const wait = (ms: number) => (ahead += ms);

const warnings: string[] = [];
console.warn = (...a: unknown[]) => void warnings.push(a.join(" "));

const ORIGIN = "http://localhost:3100";
const HOME = "203.0.113.7";
const OFFICE = "198.51.100.20";

/** One request from an address, with a token if there is one. */
function ask(path: string, opts: { from?: string; auth?: string; body?: BodyInit; method?: string } = {}) {
  return new Request(`${ORIGIN}${path}`, {
    method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
    headers: {
      "x-forwarded-for": opts.from ?? HOME,
      ...(opts.auth ? { Authorization: opts.auth } : {}),
      ...(typeof opts.body === "string" ? { "Content-Type": "application/json" } : {}),
    },
    body: opts.body,
    ...(opts.body instanceof ReadableStream ? { duplex: "half" } : {}),
  } as RequestInit);
}

/** Uses a limit up to its last request. */
function spend(name: LimitName, who: string, max: number) {
  for (let i = 0; i < max; i++) if (takeLimit(name, who)) throw new Error(`${name} ended after ${i} requests, not ${max}`);
}

/** The 429 every endpoint gives: when to come back, and never kept by a cache. */
function refused(res: Response, most: number) {
  const after = Number(res.headers.get("retry-after"));
  return res.status === 429 && Number.isInteger(after) && after >= 1 && after <= most && res.headers.get("cache-control") === "no-store";
}

async function main() {
  const [{ db }] = await prisma.$queryRaw<{ db: string }[]>`select current_database() as db`;
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "") || !db.includes("test")) {
    throw new Error(`Refusing to run against ${db}: needs a local database with "test" in its name.`);
  }

  console.log("counting");
  const results = Array.from({ length: 122 }, () => takeLimit("visit", HOME));
  check("120 requests go through, the 121st and 122nd don't", results.slice(0, 120).every((r) => r === 0) && results[120] > 0 && results[121] > 0);
  check("it says how long to wait, at most the whole minute", results[120] >= 59 && results[120] <= 60, results[120]);
  check("another caller isn't held up", takeLimit("visit", OFFICE) === 0);
  check("the same caller isn't held up elsewhere", takeLimit("oauth-token", HOME) === 0);
  wait(45_000);
  const left = takeLimit("visit", HOME);
  check("the wait gets shorter", left > 0 && left <= 15, left);
  wait(16_000);
  check("after a minute it starts again", takeLimit("visit", HOME) === 0);
  check("used-up limits are logged once each, without saying who", warnings.length === 1 && warnings[0].includes("visit") && !warnings[0].includes(HOME), warnings);

  resetRateLimits();
  const MINUTE = 60;
  const expected: [LimitName, number, number][] = [
    ["api-key", 300, MINUTE], ["api-post", 60, MINUTE], ["api-upload", 60, MINUTE], ["connector-token", 120, MINUTE],
    ["unknown-token", 120, MINUTE], ["oauth-register", 300, 15 * MINUTE], ["oauth-token", 120, MINUTE],
    ["guest-checkout", 20, 15 * MINUTE], ["visit", 120, MINUTE],
    ["mobile-start", 30, 15 * MINUTE], ["mobile-start-email", 3, 15 * MINUTE], ["mobile-verify", 80, 15 * MINUTE], ["mobile-verify-email", 8, 15 * MINUTE],
  ];
  for (const [name, max, seconds] of expected) {
    spend(name, "someone", max);
    const next = takeLimit(name, "someone");
    check(`${name}: ${max} in ${seconds / MINUTE} min`, next > seconds - 5 && next <= seconds, next);
  }

  resetRateLimits();
  spend("oauth-register", "first", 300);
  spend("oauth-register", "second", 300);
  for (let i = 0; i < MAX_CALLERS - 2; i++) takeLimit("oauth-register", `flood ${i}`);
  check("thousands of callers: the earlier ones are still remembered", takeLimit("oauth-register", "first") > 0 && takeLimit("oauth-register", "second") > 0);
  check("one more than fits is served, not refused", takeLimit("oauth-register", "one more") === 0);
  check("...and only the oldest is forgotten", takeLimit("oauth-register", "second") > 0 && takeLimit("oauth-register", "first") === 0);

  console.log("\nwho is asking");
  const from = (value?: string) => clientIp(new Headers(value === undefined ? {} : { "x-forwarded-for": value }));
  check("the address Caddy writes", from(HOME) === HOME && from("2001:db8::1") === "2001:db8::1");
  check("only the last one counts: a visitor can add others in front", from(`6.6.6.6, ${HOME}`) === HOME);
  check("anything else is nobody in particular", from() === null && from("") === null && from("<script>") === null);

  // ---- Setup ----
  const ws = await prisma.workspace.create({ data: { name: "Limits", plan: "AGENCY" } });
  const user = await prisma.user.create({
    data: { email: "limits@test.local", role: "ADMIN", workspaceId: ws.id, memberships: { create: { workspaceId: ws.id, role: "ADMIN" } } },
  });
  const newKey = async () => {
    const { key, prefix, hash } = generateApiKey();
    const { id } = await prisma.apiKey.create({ data: { name: "test", prefix, hash, userId: user.id, workspaceId: ws.id } });
    return { auth: `Bearer ${key}`, id };
  };
  const good = await newKey();
  const spare = await newKey();
  const madeUp = () => `Bearer ${generateApiKey().key}`;

  console.log("\nAPI keys");
  resetRateLimits();
  check("a good key works", (await listClients(ask("/api/v1/clients", { auth: good.auth }))).status === 200);
  spend("api-key", good.id, 299);
  const over = await listClients(ask("/api/v1/clients", { auth: good.auth }));
  const overBody = await over.json();
  check("over 300 in a minute: 429 with Retry-After", refused(over, 60), Object.fromEntries(over.headers));
  check("...in the API's usual shape, in words", Object.keys(overBody).join() === "error" && /^Too many requests\. Try again in \d+ seconds?\.$/.test(overBody.error), overBody);
  check("...from any address", refused(await listPosts(ask("/api/v1/posts", { auth: good.auth, from: OFFICE })), 60));
  check("the workspace's other key still works", (await listClients(ask("/api/v1/clients", { auth: spare.auth }))).status === 200);
  wait(60_000);
  check("a minute later it works again", (await listClients(ask("/api/v1/clients", { auth: good.auth }))).status === 200);

  console.log("\nmade-up keys");
  resetRateLimits();
  check("the first ones are a 401", (await listClients(ask("/api/v1/clients", { auth: madeUp(), from: OFFICE }))).status === 401);
  spend("unknown-token", OFFICE, 119);
  check("too many from one address: 429", refused(await listClients(ask("/api/v1/clients", { auth: madeUp(), from: OFFICE })), 60));
  check("a key that works isn't held up by them, not even at its first use", (await listClients(ask("/api/v1/clients", { auth: (await newKey()).auth, from: OFFICE }))).status === 200);
  await prisma.apiKey.update({ where: { id: spare.id }, data: { revokedAt: new Date() } });
  check("a revoked key is one of them", refused(await listClients(ask("/api/v1/clients", { auth: spare.auth, from: OFFICE })), 60));
  check("other addresses aren't held up", (await listClients(ask("/api/v1/clients", { auth: madeUp() }))).status === 401);
  check("no key at all is always a 401", (await listClients(ask("/api/v1/clients", { from: OFFICE }))).status === 401);

  console.log("\ncreating posts and uploads");
  resetRateLimits();
  const client = await prisma.client.create({ data: { name: "Acme", workspaceId: ws.id } });
  const account = await prisma.socialAccount.create({
    data: { clientId: client.id, platform: "LINKEDIN", externalId: "urn:li:person:1", displayName: "Acme", accessToken: encrypt("t") },
  });
  const draft = JSON.stringify({ clientId: client.id, accountIds: [account.id], body: "Hello", action: "draft" });
  const made = await createPost(ask("/api/v1/posts", { auth: good.auth, body: draft }));
  const { id } = await made.json();
  check("a post is made", made.status === 201);
  while (!takeLimit("api-post", good.id));
  check("over 60 posts in a minute: 429", refused(await createPost(ask("/api/v1/posts", { auth: good.auth, body: draft })), 60));
  check("...and no post is made", (await prisma.post.count({ where: { clientId: client.id } })) === 1);
  check("reading still works", (await getPost(ask(`/api/v1/posts/${id}`, { auth: good.auth }), { params: Promise.resolve({ id }) })).status === 200);
  while (!takeLimit("api-upload", good.id));
  check("over 60 uploads in a minute: 429", refused(await presign(ask("/api/v1/media/presign", { auth: good.auth, body: "{}" })), 60));

  console.log("\nconnector");
  resetRateLimits();
  const app = await prisma.oAuthClient.create({ data: { name: "Claude", redirectUris: ["https://claude.ai/cb"] } });
  const madeUpAccess = () => `Bearer cuo_at_${generateApiKey().key}`;
  let auth = madeUpAccess();
  const grant = await prisma.oAuthGrant.create({
    data: {
      clientId: app.id, userId: user.id, workspaceId: ws.id, scope: "cue", accessHash: hashApiKey(auth.slice(7)), refreshHash: hashApiKey("renew"),
      accessExpires: new Date(realNow() + 3_600_000), refreshExpires: new Date(realNow() + 3_600_000),
    },
  });
  const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
  check("an assistant's request works", (await mcp(ask("/api/mcp", { auth, body: ping }))).status === 200);
  spend("connector-token", grant.id, 119);
  const busy = await mcp(ask("/api/mcp", { auth, body: ping }));
  check("over 120 in a minute: 429 with Retry-After, saying so", refused(busy, 60) && /^Too many requests/.test((await busy.json()).error));
  const renewal = await token(new Request(`${ORIGIN}/api/oauth/token`, { method: "POST", headers: { "x-forwarded-for": HOME }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "renew" }) }));
  const stale = auth;
  auth = `Bearer ${(await renewal.json()).access_token}`;
  check("a new token doesn't start a new count", renewal.status === 200 && auth !== stale && refused(await mcp(ask("/api/mcp", { auth, body: ping })), 60));
  wait(60_000);
  check("a minute later it works again", (await mcp(ask("/api/mcp", { auth, body: ping }))).status === 200);
  spend("unknown-token", OFFICE, 120);
  check("strangers' made-up tokens run out", refused(await mcp(ask("/api/mcp", { auth: madeUpAccess(), body: ping, from: OFFICE })), 60));
  check("...without holding up the real one from that address", (await mcp(ask("/api/mcp", { auth, body: ping, from: OFFICE }))).status === 200);
  const { accessExpires } = await prisma.oAuthGrant.update({ where: { id: grant.id }, data: { accessExpires: new Date(realNow() - 1000) }, select: { accessExpires: true } });
  const ranOut = await mcp(ask("/api/mcp", { auth, body: ping, from: OFFICE }));
  check("...nor one that ran out: its 401 makes the app renew it", accessExpires < new Date() && ranOut.status === 401 && !!ranOut.headers.get("www-authenticate"), ranOut.status);
  await prisma.oAuthGrant.update({ where: { id: grant.id }, data: { accessExpires: new Date(realNow() + 3_600_000) } });

  const create = async (who: string) => {
    const call = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "create_post", arguments: { clientId: client.id, accountIds: [account.id], text: "From chat", action: "draft" } } };
    return (await (await mcp(ask("/api/mcp", { auth: who, body: JSON.stringify(call) }))).json()).result as { isError: boolean; content: { text: string }[] };
  };
  const posts = () => prisma.post.count({ where: { clientId: client.id } });
  const before = await posts();
  check("an assistant makes a post", !(await create(auth)).isError && (await posts()) === before + 1);
  spend("api-post", grant.id, 59);
  const sixtyFirst = await create(auth);
  check("over 60 in a minute: it's told to wait, and no post is made", sixtyFirst.isError && /^Too many requests\. Try again in \d+ seconds?\.$/.test(sixtyFirst.content[0].text) && (await posts()) === before + 1, sixtyFirst);
  spend("api-post", good.id, 60);
  check("posts made with an API key count together, here and through the API", (await create(good.auth)).isError && (await posts()) === before + 1);
  let read = false;
  const body = new ReadableStream({ pull(c) { read = true; c.enqueue(new TextEncoder().encode("x")); c.close(); } }, { highWaterMark: 0 });
  const stranger = await mcp(ask("/api/mcp", { body }));
  check("without a token: 401 before the message is read", stranger.status === 401 && !read && !!stranger.headers.get("www-authenticate"));
  check("signed in, a message that isn't JSON is a 400", (await mcp(ask("/api/mcp", { auth, body: "{" }))).status === 400);

  console.log("\nconnector sign-in");
  resetRateLimits();
  const hello = JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/cb"] });
  check("an app registers", (await register(ask("/api/oauth/register", { body: hello }))).status === 201);
  while (!takeLimit("oauth-register", HOME));
  const apps = await prisma.oAuthClient.count();
  const crowd = await register(ask("/api/oauth/register", { body: hello }));
  check("too many from one address: 429, too_many_requests", refused(crowd, 900) && (await crowd.json()).error === "too_many_requests");
  check("...and nothing is saved", (await prisma.oAuthClient.count()) === apps);
  check("other addresses can still register", (await register(ask("/api/oauth/register", { body: hello, from: OFFICE }))).status === 201);
  const swap = (headers: Record<string, string> = {}) =>
    token(new Request(`${ORIGIN}/api/oauth/token`, { method: "POST", headers: { "x-forwarded-for": HOME, ...headers }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "nope" }) }));
  const broken = await swap({ Authorization: `Basic ${Buffer.from("%E0%A4%A:").toString("base64")}` });
  check("a broken Authorization header is a 400, not a crash", broken.status === 400 && (await broken.json()).error === "invalid_request");
  check("a wrong refresh token is invalid_grant", (await (await swap()).json()).error === "invalid_grant");
  while (!takeLimit("oauth-token", HOME));
  const often = await swap();
  const oftenBody = await often.json();
  check("too many: 429, too_many_requests, never invalid_grant", refused(often, 60) && oftenBody.error === "too_many_requests" && /^Too many requests/.test(oftenBody.error_description), oftenBody);

  console.log("\nvisits");
  resetRateLimits();
  const visit = () => track(new Request(`${ORIGIN}/api/track`, {
    method: "POST",
    headers: { "x-forwarded-for": HOME, origin: ORIGIN, host: new URL(ORIGIN).host, "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/145.0 Safari/537.36" },
    body: JSON.stringify({ type: "view", visit: crypto.randomUUID(), pv: crypto.randomUUID(), path: "/pricing" }),
  }));
  const visits = () => prisma.siteVisit.count();
  await visit();
  check("a visit is counted", (await visits()) === 1, await visits());
  spend("visit", HOME, 118);
  await visit();
  const tooMany = await visit();
  check("the 121st message in a minute isn't, and nobody is told", (await visits()) === 2 && tooMany.status === 204, await visits());

  console.log("\nnever limited");
  const files = ["src/app/api/cron", "src/app/api/webhooks", "src/app/api/health", "src/app/api/mailer"]
    .flatMap((dir) => readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith("route.ts")).map((f) => `${dir}/${f}`));
  check("scheduled jobs, webhooks and the health check", files.length > 5 && files.every((f) => !readFileSync(f, "utf8").includes("rate-limit")), files);

  console.log("\nbefore a route runs");
  // proxy.ts keeps browser sessions fresh. Where it runs, Next first reads the
  // whole request into memory, so it may only run where a session is used.
  const routes = readdirSync("src/app/api", { recursive: true, encoding: "utf8" })
    .map((f) => f.replaceAll("\\", "/"))
    .filter((f) => f.endsWith("/route.ts"));
  const withSession = routes.filter((f) => /@\/lib\/(auth|oauth-guard)"/.test(readFileSync(`src/app/api/${f}`, "utf8")));
  const proxied = routes.filter((f) => proxyRunsFor({ config: proxyConfig, nextConfig: {}, url: `/api/${f.replace("/route.ts", "").replace(/\[[^\]]+\]/g, "x1")}` }));
  check("only routes that use the browser session wait for the whole request", withSession.length > 5 && withSession.length < routes.length && proxied.join() === withSession.join(), {
    proxiedWithoutNeed: proxied.filter((f) => !withSession.includes(f)),
    notProxied: withSession.filter((f) => !proxied.includes(f)),
  });
  check("pages do too", ["/", "/login", "/queue", "/approve/x", "/api-docs"].every((url) => proxyRunsFor({ config: proxyConfig, nextConfig: {}, url })));

  console.log(`\n${passed} passed, ${failed} failed`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
