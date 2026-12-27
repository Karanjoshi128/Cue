import { subscribe } from "node:diagnostics_channel";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import { log } from "@/lib/log";
import { prisma } from "@/lib/prisma";

// How long Cue takes to answer, for the admin System page (admin-health.ts).
// Requests are only counted: how many of each kind took about how long, per
// hour. Which page it was and who asked is never kept.

/** Every kind of request, in the order the System page lists them. */
export const ROUTE_GROUPS = [
  // `waits`: slow by design, because it waits for a platform, an AI model or a file.
  { name: "app", waits: false, label: "App pages", about: "The dashboard, composer, calendar, queue and the other pages behind sign-in." },
  { name: "action", waits: true, label: "Actions", about: "What people do on a page: save, post now, write with AI, pay." },
  { name: "prefetch", waits: false, label: "Pages loaded ahead", about: "What links fetch before the click. A page the menu loads when you point at it counts under App pages." },
  { name: "public", waits: false, label: "Public pages", about: "Home, pricing, help, link pages, approval links and the sign-in page." },
  { name: "admin", waits: false, label: "Admin panel", about: "These pages." },
  { name: "api-v1", waits: true, label: "API", about: "Programs with an API key (/api/v1)." },
  { name: "mcp", waits: true, label: "AI connector", about: "Claude and ChatGPT working in Cue (/api/mcp)." },
  { name: "mobile", waits: false, label: "Admin app", about: "The admin app on a phone (/api/mobile)." },
  { name: "oauth", waits: true, label: "Connecting accounts", about: "Going to a platform or an AI assistant and back, and signing out." },
  { name: "upload", waits: true, label: "Uploads", about: "Asks where a file may go (/api/upload). The file itself goes straight to storage and isn't timed." },
  { name: "webhook", waits: false, label: "Webhooks", about: "Messages from Instagram, Razorpay and Resend (/api/webhooks)." },
  { name: "cron", waits: true, label: "Background jobs", about: "The timers at the top of this page (/api/cron)." },
  { name: "track", waits: false, label: "Visit counter", about: "Counts visits to the public pages (/api/track)." },
  { name: "health", waits: false, label: "Health check", about: "Asks whether Cue is up (/api/health)." },
  { name: "image", waits: true, label: "Resized images", about: "Pictures made to fit the screen (/_next/image)." },
  { name: "static", waits: false, label: "Static files", about: "Scripts, styles, fonts and Cue's own pictures." },
  { name: "other", waits: false, label: "Everything else", about: "Addresses that don't exist, and a few small routes." },
] as const;
export type RouteGroup = (typeof ROUTE_GROUPS)[number]["name"];

const under = (...starts: string[]) => new RegExp(`^/(?:${starts.join("|")})(?:/|$)`);

/** The first match counts. scripts/e2e-response-times.ts fails for a new page that isn't here. */
const GROUP_BY_PATH: [RegExp, RouteGroup][] = [
  [under("_next/image"), "image"],
  [under("_next"), "static"],
  [under("api/v1"), "api-v1"],
  [under("api/mcp"), "mcp"],
  [under("api/mobile"), "mobile"],
  [under("api/oauth", "auth/callback", "logout"), "oauth"],
  [/^\/\.well-known\/oauth-/, "oauth"],
  [under("api/upload"), "upload"],
  [under("api/webhooks", "api/mailer/webhook"), "webhook"],
  [under("api/cron"), "cron"],
  [under("api/track"), "track"],
  [under("api/health"), "health"],
  [under("api"), "other"],
  [/\.(?:avif|css|gif|glb|ico|jpe?g|js|map|mp4|png|svg|txt|webmanifest|webp|woff2?|xml)$/, "static"],
  // Asked every 15 seconds while Analytics is open, and a picture: neither says how fast a page is.
  [/^\/(?:admin\/analytics\/live|b\/[^/]+\/opengraph-image)/, "other"],
  [under("admin"), "admin"],
  [under("automations", "bio", "calendar", "clients", "composer", "dashboard", "guide", "onboarding", "queue", "replies", "settings"), "app"],
  [under("about", "approve", "b", "contact", "data-deletion", "help", "invite", "locked", "login", "oauth/authorize", "pricing", "privacy", "refund-policy", "shipping-policy", "terms", "unsubscribe"), "public"],
  [/^\/$/, "public"],
];
const PAGES: RouteGroup[] = ["app", "admin", "public"];

export function routeGroupOf(method: string, url: string, headers: IncomingHttpHeaders): RouteGroup {
  const path = url.split("?", 1)[0];
  const group = GROUP_BY_PATH.find(([pattern]) => pattern.test(path))?.[1] ?? "other";
  if (!PAGES.includes(group)) return group;
  if (method === "POST") return "action";
  return headers["next-router-prefetch"] || headers["next-router-segment-prefetch"] ? "prefetch" : group;
}

/*
 * A time goes into one of 73 buckets, each reaching 19% further than the one
 * before: up to 1 ms, 1.2, 1.4, 1.7, 2 and so on, to 4 minutes and over.
 * Counts per bucket add up over hours and processes; percentiles can't.
 */
export const bucketOf = (ms: number) => (ms <= 1 ? 0 : Math.min(72, Math.ceil(4 * Math.log2(ms))));
export const bucketMs = (bucket: number) => 2 ** (bucket / 4);

/** The time that `percent` of the requests stayed within, or null if they are too few to say. `rows` in bucket order. */
export function percentile(rows: { bucket: number; count: number }[], percent: number): number | null {
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  // Any fewer, and it would just be the slowest request.
  if (total * (100 - percent) >= 100) {
    let seen = 0;
    for (const row of rows) {
      seen += row.count;
      if (seen * 100 >= total * percent) return bucketMs(row.bucket);
    }
  }
  return null;
}

interface Row {
  hour: string;
  routeGroup: RouteGroup;
  bucket: number;
  count: number;
  errors: number;
  aborted: number;
}

/** Rows kept while they can't be saved: a day of them or more, in about 1 MB. Past this, the oldest is dropped. */
export const MAX_ROWS = 5_000;
let unsaved = new Map<string, Row>();

function add(rows: Map<string, Row>, row: Row) {
  const key = `${row.hour} ${row.routeGroup} ${row.bucket}`;
  const known = rows.get(key);
  if (known) {
    known.count += row.count;
    known.errors += row.errors;
    known.aborted += row.aborted;
    return;
  }
  rows.set(key, row);
  if (rows.size > MAX_ROWS) rows.delete(rows.keys().next().value!);
}

/** Counts one request. `status` is null if the visitor left before the end of the answer. */
export function countRequest(routeGroup: RouteGroup, ms: number, status: number | null) {
  add(unsaved, {
    hour: `${new Date().toISOString().slice(0, 13)}:00`,
    routeGroup,
    bucket: bucketOf(ms),
    count: status === null ? 0 : 1,
    errors: status !== null && status >= 500 ? 1 : 0,
    aborted: status === null ? 1 : 0,
  });
}

/** Asked first, because Prisma prints every query that fails. */
async function tableExists(): Promise<boolean> {
  const [row] = await prisma.$queryRaw<{ exists: boolean }[]>`SELECT to_regclass('"ResponseTime"') IS NOT NULL AS exists`;
  return row.exists;
}

export async function addToTable(rows: Row[]) {
  if (!(await tableExists())) throw new Error("the table is missing, run prisma/manual/2026-12-27-response-times.sql");
  // Sorted, so that two processes can't each hold a row the other waits for.
  await prisma.$executeRaw`
    INSERT INTO "ResponseTime" ("hour", "routeGroup", "bucket", "count", "errors", "aborted")
    SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
      AS r("hour" timestamp, "routeGroup" text, "bucket" int, "count" int, "errors" int, "aborted" int)
    ORDER BY 1, 2, 3
    ON CONFLICT ("hour", "routeGroup", "bucket") DO UPDATE SET
      "count" = "ResponseTime"."count" + EXCLUDED."count",
      "errors" = "ResponseTime"."errors" + EXCLUDED."errors",
      "aborted" = "ResponseTime"."aborted" + EXCLUDED."aborted"`;
}

let saving = false;
let failed = false;

/** Moves what was counted into the database. Never throws: what can't be saved is kept for the next time. */
export async function saveCounts() {
  if (saving || !unsaved.size) return;
  saving = true;
  const rows = unsaved;
  unsaved = new Map();
  try {
    await addToTable([...rows.values()]);
    failed = false;
  } catch (e) {
    for (const row of unsaved.values()) add(rows, row);
    unsaved = rows;
    if (!failed) log.error("response-times", "couldn't save, still trying", { err: e });
    failed = true;
  }
  saving = false;
}

/** Times every request of this process from now on. */
export function startResponseTimes() {
  setInterval(saveCounts, 30_000).unref();
  // Also once it goes quiet: a deploy stops the old process 5 seconds after its last visitor.
  const quiet = setTimeout(saveCounts, 2_000).unref();
  subscribe("http.server.request.start", (message) => {
    const { request, response } = message as {
      request: { method: string; url: string; headers: IncomingHttpHeaders };
      response: ServerResponse;
    };
    const startedAt = performance.now();
    // Now, because Next changes the address and the headers while it answers.
    const routeGroup = routeGroupOf(request.method, request.url, request.headers);
    response.once("close", () => {
      countRequest(routeGroup, performance.now() - startedAt, response.writableFinished ? response.statusCode : null);
      quiet.refresh();
    });
  });
}

/** Deletes counts older than 90 days. */
export async function pruneResponseTimes() {
  if (!(await tableExists())) return;
  await prisma.responseTime.deleteMany({ where: { hour: { lt: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000) } } });
}
