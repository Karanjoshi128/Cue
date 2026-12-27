/*
 * Response times (src/lib/response-times.ts): what each request counts as,
 * the timing of real requests to a small server, and the counts in the
 * database, up to what Admin > System shows. Against a THROWAWAY local Postgres:
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:55432/cue_test \
 *   TOKEN_ENC_KEY=<64 hex> npx tsx scripts/e2e-response-times.ts
 * The page itself, on a production build, is checked by scripts/test/browser.py.
 */
import { execFileSync } from "child_process";
import diagnostics from "diagnostics_channel";
import { readdirSync } from "fs";
import { createServer } from "http";
import type { AddressInfo } from "net";
import { mock } from "node:test";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { getResponseTimes, getSystemPage, RESPONSE_RANGES } from "@/lib/admin-health";
import { mobileAdminPrincipal } from "@/lib/mobile/principal";
import { addToTable, bucketMs, bucketOf, countRequest, MAX_ROWS, percentile, ROUTE_GROUPS, routeGroupOf, saveCounts, type RouteGroup } from "@/lib/response-times";
import { POST as cleanUp } from "@/app/api/cron/media-retention/route";
import { register } from "@/instrumentation";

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

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const ADMIN = "admin@test.local";
const SECRET = "clean-up-secret";
Object.assign(process.env, { PLATFORM_ADMIN_EMAILS: ADMIN, CRON_SECRET: SECRET });

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const [today, week, month] = RESPONSE_RANGES;
const as = <T>(email: string, fn: () => Promise<T>) => mobileAdminPrincipal.run({ email, verifiedAt: new Date() }, fn);
/** What Admin > System shows. */
async function shown(range = today) {
  const times = await as(ADMIN, () => getResponseTimes(range));
  if (!times) throw new Error("the response times can't be read");
  return { ...times, of: (name: RouteGroup) => times.groups.find((g) => g.name === name)! };
}
/** The whole table, added up per kind of request: answered, errors, left early. */
async function saved() {
  const rows = await prisma.responseTime.groupBy({ by: ["routeGroup"], _sum: { count: true, errors: true, aborted: true }, orderBy: { routeGroup: "asc" } });
  return rows.map((r) => `${r.routeGroup} ${r._sum.count} ${r._sum.errors} ${r._sum.aborted}`).join(", ");
}
const empty = () => prisma.responseTime.deleteMany();
/** Requests that took this long, `ago` milliseconds back. */
const row = (routeGroup: RouteGroup, ms: number, ago = 0, count = 1) => ({
  hour: new Date(Date.now() - ago).toISOString().slice(0, 13) + ":00",
  routeGroup,
  bucket: bucketOf(ms),
  count,
  errors: 0,
  aborted: 0,
});

/** Runs `fn` and returns what was logged meanwhile, also by Prisma. Console is as before afterwards, which register() would change. */
async function logged(fn: () => Promise<unknown>) {
  const { log, info, warn, error } = console;
  const lines: string[] = [];
  console.log = console.info = console.warn = console.error = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  await fn().finally(() => Object.assign(console, { log, info, warn, error }));
  return lines;
}

async function main() {
  const [{ db }] = await prisma.$queryRaw<{ db: string }[]>`select current_database() as db`;
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "") || !db.includes("test")) {
    throw new Error(`Refusing to run against ${db}: needs a local database with "test" in its name.`);
  }

  console.log("what a request counts as");
  const TOKEN = "Zk3x-9_secret";
  const expected: [RouteGroup, ...string[]][] = [
    ["static", "/_next/static/chunks/app.js", "/landing/hero.avif", "/help/queue-page.png", "/favicon.ico", "/robots.txt", "/sitemap.xml"],
    ["image", "/_next/image?url=%2Flanding%2Fgym.webp&w=640&q=75"],
    ["public", "/", "/?utm_source=x", "/about", "/pricing", "/help/queue", "/contact", "/privacy", "/login?next=/queue", "/b/northwind", "/b/northwind/go/x", "/locked", "/oauth/authorize?client_id=x"],
    ["public", `/approve/${TOKEN}`, `/approve/e/${TOKEN}`, `/invite/${TOKEN}`, `/unsubscribe/${TOKEN}`],
    ["app", "/dashboard", "/composer?edit=x", "/calendar", "/queue", "/clients/linkedin-pages", "/automations", "/replies", "/bio", "/settings", "/guide/queue", "/onboarding"],
    ["admin", "/admin", "/admin/system", "/admin/analytics", "/admin/analytics/visits/x"],
    ["api-v1", "/api/v1/posts", "/api/v1/posts/x"],
    ["mcp", "/api/mcp"],
    ["oauth", "/api/oauth/instagram/callback?code=x", "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server/api/mcp", "/auth/callback", "/logout"],
    ["cron", "/api/cron/publish"],
    ["webhook", "/api/webhooks/instagram", `/api/mailer/webhook/${TOKEN}`],
    ["mobile", "/api/mobile/v1/system"],
    ["upload", "/api/upload", "/api/upload/presign"],
    ["track", "/api/track"],
    ["health", "/api/health"],
    ["other", "/admin/analytics/live", "/b/northwind/opengraph-image?1f2e", "/api/automations/leads", `/api/mailer/unsubscribe/${TOKEN}`, "/wp-login.php", "/.env", "/dashboards", "/api/v10", "/api/constructor", "//dashboard", "*"],
  ];
  for (const [group, ...urls] of expected) {
    const wrong = urls.filter((url) => routeGroupOf("GET", url, {}) !== group);
    check(`${urls.join(", ")}: counted as "${ROUTE_GROUPS.find((g) => g.name === group)!.label}"`, !wrong.length, wrong);
  }
  check("every kind of request is in that list, or below", ROUTE_GROUPS.every((g) => ["action", "prefetch"].includes(g.name) || expected.some(([name]) => name === g.name)));
  check("a POST to a page is an action", ["/queue", "/login", "/admin/users"].every((url) => routeGroupOf("POST", url, {}) === "action"));
  check("a POST to anything else isn't", routeGroupOf("POST", "/api/v1/posts", {}) === "api-v1" && routeGroupOf("POST", "/xmlrpc.php", {}) === "other");
  const ahead = [{ "next-router-prefetch": "1" }, { "next-router-segment-prefetch": "/_tree" }];
  check("what Next marks as fetched ahead is counted apart from a page that's opened", ahead.every((h) => routeGroupOf("GET", "/queue", h) === "prefetch" && routeGroupOf("GET", "/api/health", h) === "health"));

  const files = readdirSync("src/app", { recursive: true, encoding: "utf8" }).map((f) => f.replaceAll("\\", "/"));
  const pages = files
    .filter((f) => /(^|\/)(page\.tsx|route\.ts)$/.test(f))
    .map((file) => ({ file, url: `/${file.replace(/\(app\)\/|\/?(page\.tsx|route\.ts)$/g, "").replace(/\[[^\]]+\]/g, "x")}` }));
  const small = ["/admin/analytics/live", "/api/automations/click/x", "/api/automations/leads", "/api/mailer/unsubscribe/x", "/api/posts/status"];
  const unnamed = pages.filter((p) => routeGroupOf("GET", p.url, {}) === "other").map((p) => p.url).sort();
  check("every page and route of Cue has a kind, apart from five small ones", pages.length > 70 && unnamed.join() === small.join(), unnamed);
  const misplaced = pages.filter((p) => p.file.startsWith("(app)/") !== (routeGroupOf("GET", p.url, {}) === "app") && p.url !== "/onboarding");
  check("the app's pages are the ones behind sign-in", !misplaced.length, misplaced);
  const pictures = readdirSync("public", { recursive: true, encoding: "utf8", withFileTypes: true }).filter((f) => f.isFile() && routeGroupOf("GET", `/${f.name}`, {}) !== "static");
  check("every file in public/ is a static file", !pictures.length, pictures);

  console.log("\ntimes and percentiles");
  check("0 and 1 ms go in the first bucket, 1.01 ms in the next", bucketOf(0) === 0 && bucketOf(1) === 0 && bucketOf(1.01) === 1);
  check("4 minutes and an hour end up in the last bucket", bucketOf(4 * 60_000) === 72 && bucketOf(HOUR) === 72);
  const times = Array.from({ length: 200_000 }, (_, i) => 1 + i * 1.3);
  check("up to there, a time is shown at most 19% too high and never too low", times.every((ms) => bucketMs(bucketOf(ms)) >= ms * 0.999999 && bucketMs(bucketOf(ms)) < ms * 1.19));
  const some = (count: number) => [{ bucket: 8, count }];
  check("p50 needs 2 requests, p95 needs 20 and p99 needs 100", [[1, 50], [19, 95], [99, 99]].every(([n, p]) => percentile(some(n), p) === null && percentile(some(n + 1), p) === 4));
  check("no requests, no percentile", percentile([], 50) === null && percentile(some(0), 50) === null);
  check("one slow request in 20 shows in p99 only", percentile([{ bucket: 0, count: 95 }, { bucket: 40, count: 5 }], 95) === 1 && percentile([{ bucket: 0, count: 95 }, { bucket: 40, count: 5 }], 99) === 1024);

  console.log("\ncounts in the database");
  // From here on it is always 12:20, or whatever time a check sets.
  const now = Date.parse("2026-12-27T12:20:00Z");
  mock.timers.enable({ apis: ["Date"], now });
  await empty();
  const batch = ROUTE_GROUPS.flatMap((g) => Array.from({ length: 73 }, (_, bucket) => ({ ...row(g.name, 0), bucket, count: 2, errors: 1, aborted: 3 })));
  await Promise.all(Array.from({ length: 20 }, (_, i) => addToTable(i % 2 ? batch : batch.toReversed())));
  const summed = await prisma.responseTime.findMany();
  check("twenty writers at once add up, whatever order they write in", summed.length === batch.length && summed.every((r) => r.count === 40 && r.errors === 20 && r.aborted === 60), summed.length);

  await empty();
  countRequest("public", 5, 200);
  let slow: Promise<void> | undefined;
  const next = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`LOCK TABLE "ResponseTime"`;
    slow = saveCounts();
    countRequest("public", 5, 200);
    return Promise.race([saveCounts(), sleep(1_000).then(() => "started another one")]);
  });
  await slow;
  const first = await saved();
  await saveCounts();
  check("one save at a time: what is counted during a slow one is for the next", !next && first === "public 1 0 0" && (await saved()) === "public 2 0 0", { next, first, then: await saved() });

  await empty();
  countRequest("public", 5, 200);
  let failing: Promise<unknown> | undefined;
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`ALTER TABLE "ResponseTime" ADD CONSTRAINT "takes_nothing" CHECK (false) NOT VALID`;
    failing = logged(saveCounts);
    countRequest("public", 5, 200);
  });
  await failing;
  const refused = await saved();
  await prisma.$executeRaw`ALTER TABLE "ResponseTime" DROP CONSTRAINT "takes_nothing"`;
  await saveCounts();
  check("a write that fails is tried again, with what came in meanwhile", refused === "" && (await saved()) === "public 2 0 0", { refused, then: await saved() });

  await empty();
  for (let ms = 1; ms <= 1000; ms++) {
    mock.timers.setTime(now - (ms % 5) * HOUR);
    countRequest("app", ms, 200);
  }
  mock.timers.setTime(now);
  await saveCounts();
  const { p50, p95, p99, requests } = (await shown()).of("app");
  const near = (shownAs: number | null, ms: number) => shownAs !== null && shownAs >= ms && shownAs < ms * 1.19;
  check("1,000 requests of 1 to 1,000 ms over five hours: p50 is 500, p95 is 950 and p99 is 990", requests === 1000 && near(p50, 500) && near(p95, 950) && near(p99, 990), { p50, p95, p99, requests });

  await empty();
  await addToTable([row("app", 100, 0, 30), row("app", 200, 3 * HOUR, 40), row("app", 400, 23 * HOUR, 50), row("app", 800, 6 * DAY, 60), row("app", 1600, 29 * DAY, 70), row("app", 3200, 31 * DAY, 80), row("public", 5, 3 * HOUR, 19)]);
  countRequest("public", 5, 503);
  countRequest("public", 5, 404);
  countRequest("public", 5, null);
  await saveCounts();
  const [day, days7, days30] = [await shown(today), await shown(week), await shown(month)];
  check("24 hours, 7 days and 30 days each count their own requests", [day, days7, days30].map((s) => s.of("app").requests).join() === "120,180,250", [day, days7, days30].map((s) => s.of("app").requests));
  check("only an answer of 500 or more is an error, and one nobody waited for isn't a request", day.of("public").requests === 21 && day.of("public").errors === 1 && day.of("public").aborted === 1, day.of("public"));
  check("a kind of request that didn't come up is still listed", day.groups.length === ROUTE_GROUPS.length && day.of("mcp").requests === 0 && day.of("mcp").p50 === null);
  const bars = day.appPages;
  const counts = (s: typeof day) => s.appPages.flatMap((b, i) => (b.requests ? [`${i}: ${b.requests}`] : [])).join(", ");
  check("the chart has 3 hours, 6 hours or a day in each bar, the last one now, and only the app's pages", [day, days7, days30].map(counts).join(" | ") === "0: 50, 6: 40, 7: 30 | 3: 60, 24: 50, 27: 70 | 0: 70, 23: 60, 29: 120", [day, days7, days30].map(counts));
  check("each bar starts where the one before ends", bars.every((b, i) => b.to.getTime() - b.from.getTime() === 3 * HOUR && (i === 0 || b.from.getTime() === bars[i - 1].to.getTime())) && bars[7].from <= new Date() && bars[7].to > new Date());
  const stranger = await as("someone@test.local", () => getResponseTimes(today)).catch((e) => e);
  check("someone who isn't a platform admin gets a 404", stranger?.digest === "NEXT_HTTP_ERROR_FALLBACK;404", stranger);

  await empty();
  await addToTable([row("app", 5, 89 * DAY), row("app", 5, 91 * DAY), row("app", 5)]);
  const hourly = () => cleanUp(new NextRequest("http://localhost/api/cron/media-retention", { method: "POST", headers: { Authorization: `Bearer ${SECRET}` } }));
  const cleaned = await (await hourly()).json();
  const kept = await prisma.responseTime.findMany({ orderBy: { hour: "asc" } });
  check("the hourly clean-up deletes what is older than 90 days, nothing else", cleaned.ok && kept.length === 2 && kept[0].hour.getTime() < Date.now() - 88 * DAY, { cleaned, kept });

  console.log("\nwithout the table");
  const shape = () => prisma.$queryRaw`
    SELECT column_name, data_type, datetime_precision, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'ResponseTime'
    UNION ALL SELECT conname, pg_get_constraintdef(oid), NULL, NULL, NULL FROM pg_constraint WHERE conrelid = '"ResponseTime"'::regclass AND contype = 'p' ORDER BY 1`;
  const fromSchema = JSON.stringify(await shape());
  await prisma.$executeRaw`DROP TABLE "ResponseTime"`;
  const lines = await logged(async () => {
    for (let i = 0; i < 3; i++) {
      countRequest("track", 5, 200);
      await saveCounts();
    }
  });
  check("the log says so once, and what to do", lines.length === 1 && lines[0].includes("prisma/manual/2026-12-27-response-times.sql"), lines);
  let answer: Response | undefined, page: unknown, none: unknown;
  const more = await logged(async () => (answer = await hourly()));
  check("the hourly clean-up does the rest of its work and logs nothing", answer?.status === 200 && !more.length, more);
  await logged(async () => ([page, none] = await as(ADMIN, () => Promise.all([getSystemPage(), getResponseTimes(today)]))));
  check("the System page only misses these numbers", page && none === null);

  // As many different rows as there can be, for six hours.
  for (let hour = 5; hour >= 0; hour--) {
    mock.timers.setTime(now - hour * HOUR);
    for (const { routeGroup, bucket } of batch) countRequest(routeGroup, bucketMs(bucket) * 0.99, 200);
    await saveCounts();
  }
  for (let i = 0; i < 2; i++) {
    execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "db", "execute", "--url", process.env.DATABASE_URL!, "--file", "prisma/manual/2026-12-27-response-times.sql"], { stdio: "pipe" });
  }
  check("the SQL file can run twice and makes the table the schema describes", JSON.stringify(await shape()) === fromSchema, await shape());
  const [{ locked }] = await prisma.$queryRaw<{ locked: boolean }[]>`SELECT relrowsecurity AS locked FROM pg_class WHERE oid = '"ResponseTime"'::regclass`;
  check("and nobody but Cue can read it", locked);
  await saveCounts();
  const perHour = await prisma.responseTime.groupBy({ by: ["hour"], _count: true, orderBy: { hour: "desc" } });
  const full = batch.length;
  check("what was counted meanwhile is saved after all: the newest 5,000 rows, the oldest are gone", MAX_ROWS === 5_000 && perHour.map((h) => h._count).join() === [full, full, full, full, MAX_ROWS - 4 * full].join(), perHour);

  console.log("\ntiming real requests");
  mock.timers.reset();
  await empty();
  const server = createServer((req, res) => {
    const { url } = req;
    // As Next does while it answers.
    req.url = "/rewritten";
    req.headers = {};
    if (url === "/composer") return; // never answers
    res.statusCode = url === "/api/v1/posts" ? 500 : 200;
    res.end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ask = (path: string, init?: RequestInit) => fetch(origin + path, init).then((res) => res.arrayBuffer());

  await register();
  await ask("/queue");
  await sleep(100);
  await saveCounts();
  check("outside production nothing is counted", (await saved()) === "");

  Object.assign(process.env, { NEXT_RUNTIME: "nodejs", NODE_ENV: "production" });
  mock.timers.enable({ apis: ["setInterval"] });
  await logged(register);
  // The two seconds start again with each request, not only here.
  await sleep(1_000);
  for (let i = 0; i < 3; i++) await ask("/queue?page=2");
  await ask("/queue", { headers: { "next-router-prefetch": "1" } });
  await ask("/queue", { method: "POST" });
  await ask("/api/v1/posts");
  await ask("/composer", { signal: AbortSignal.timeout(100) }).catch(() => {});
  const lastAt = Date.now();
  // Answered, errors, left early.
  const all = "action 1 0 0, api-v1 1 1 0, app 3 0 1, prefetch 1 0 0";
  while ((await saved()) !== all && Date.now() - lastAt < 10_000) await sleep(50);
  const waited = Date.now() - lastAt;
  check("each request counts once, as what it was when it came in, and one that's given up counts apart", (await saved()) === all, await saved());
  check("the counts are in the database two seconds after the last request", waited > 1_500 && waited < 10_000, waited);
  const left = await prisma.responseTime.findFirst({ where: { aborted: 1 } });
  check("a request is timed until its end", left && bucketMs(left.bucket) >= 100 && bucketMs(left.bucket) < 5_000, left);

  await empty();
  for (let i = 0; i < 50 && !(await saved()); i++) {
    await ask("/queue");
    await sleep(20);
    mock.timers.tick(30_000);
  }
  check("while requests keep coming, they are saved every 30 seconds", (await saved()).startsWith("app "));

  diagnostics.subscribe = () => {
    throw new Error("not in this version of Node");
  };
  const trouble = await logged(register);
  check("Cue starts even if the counting can't", trouble.length === 1 && trouble[0].includes("not in this version of Node"), trouble);

  console.log(`\n${passed} passed, ${failed} failed`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
