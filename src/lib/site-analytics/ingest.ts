import { createHash, createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { arrivalOf } from "@/lib/site-analytics/attribution";
import { countryOf, describeDevice, isBot } from "@/lib/site-analytics/agent";
import { isTrackedPath, normalizePath, UTM_PARAMS } from "@/lib/site-analytics/paths";

/**
 * Server half of Cue's own analytics (browser half: tracker.ts). Privacy:
 * the IP address is used only here, in memory, for the daily visitor hash and
 * the rate limit; it is never stored or logged. Each message is one SQL
 * statement, so a message delivered twice, or two at once, can't leave a
 * visit's counts half-written.
 */

/** Past this many pages in one visit, a script rather than a person. */
const MAX_VIEWS_PER_VISIT = 300;
/** More than an hour on one page is a tab left open. */
const MAX_SECONDS_PER_VIEW = 3600;

const uuid = z.uuid();
const text = (max: number) => z.string().trim().max(max);

const utmShape = Object.fromEntries(UTM_PARAMS.map((k) => [k, text(200).optional()])) as Record<
  (typeof UTM_PARAMS)[number],
  z.ZodOptional<z.ZodString>
>;

export const trackSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("view"),
    visit: uuid,
    pv: uuid,
    path: text(200),
    ref: text(1000).optional(),
    utm: z.object(utmShape).optional(),
    screen: text(20).optional(),
    lang: text(35).optional(),
    tz: text(60).optional(),
  }),
  z.object({
    type: z.literal("time"),
    visit: uuid,
    pv: uuid,
    s: z.number().int().min(1).max(1800),
  }),
]);

export type TrackMessage = z.infer<typeof trackSchema>;

export type RequestFacts = {
  ip: string | null;
  userAgent: string;
  host: string | null;
  cfCountry: string | null;
};

// ── rate limit ────────────────────────────────────────────
// In memory, per process: Cue runs as two pm2 processes, so the real limit is
// up to twice this. Good enough to stop one script flooding the table, and
// no database write per message just to count messages.
const LIMIT_PER_MINUTE = 120;
const buckets = new Map<string, { count: number; resetAt: number }>();

export function rateLimited(ip: string | null): boolean {
  const key = createHash("sha256").update(ip ?? "unknown").digest("hex").slice(0, 32);
  const now = Date.now();
  if (buckets.size > 20_000) {
    // A flood of distinct addresses: drop the finished windows (or all, if none have).
    for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
    if (buckets.size > 20_000) buckets.clear();
  }
  const bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + 60_000 });
    return false;
  }
  bucket.count += 1;
  return bucket.count > LIMIT_PER_MINUTE;
}

/** Today's date in India: the dashboard's days, and the visitor hash's rotation. */
function istDay(now: Date): string {
  return new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

/**
 * The same person on the same day gets the same hash; tomorrow a different
 * one, and without TOKEN_ENC_KEY nobody can work back to the IP address.
 */
function visitorHash(secret: string, ip: string | null, userAgent: string, now: Date): string {
  return createHmac("sha256", secret).update(`${istDay(now)}|${ip ?? ""}|${userAgent}`).digest("hex").slice(0, 32);
}

/** Records one message. Returns quietly for anything that isn't counted. */
export async function recordMessage(raw: unknown, facts: RequestFacts): Promise<void> {
  const parsed = trackSchema.safeParse(raw);
  if (!parsed.success || isBot(facts.userAgent)) return;
  const message = parsed.data;
  const now = new Date();
  if (message.type === "time") {
    await addTime(message, now);
    return;
  }
  const path = normalizePath(message.path);
  if (!isTrackedPath(path)) return;
  // The key the visitor hash is made with: always set in production.
  const secret = process.env.TOKEN_ENC_KEY;
  if (!secret) return;
  await addView({ ...message, path }, facts, visitorHash(secret, facts.ip, facts.userAgent, now), now);
}

// Times go in as UTC, as Prisma stores them (timestamp without time zone).
const utc = (date: Date) => date.toISOString().slice(0, -1);

/**
 * A page view. The visit is created on its first page (with where it came
 * from and the device) and counted up on later ones. A view id already
 * stored is a repeat delivery and changes nothing.
 */
async function addView(
  m: Extract<TrackMessage, { type: "view" }>,
  facts: RequestFacts,
  hash: string,
  now: Date,
): Promise<void> {
  const arrival = arrivalOf({ utm: m.utm, referrer: m.ref, ownHost: facts.host, userAgent: facts.userAgent });
  const device = describeDevice(facts.userAgent);
  const country = countryOf(facts.cfCountry, m.tz);
  const language = m.lang ? m.lang.slice(0, 35) : null;
  const at = utc(now);
  await prisma.$executeRaw`
    WITH existing AS (
      SELECT id FROM "SiteVisit" WHERE key = ${m.visit}
    ), created AS (
      INSERT INTO "SiteVisit" (id, key, "visitorHash", "startedAt", "lastSeenAt", pageviews, "engagedSeconds",
        "landingPath", "exitPath", "currentPath", referrer, source, medium, campaign,
        "deviceType", os, browser, country, language)
      SELECT ${randomUUID()}, ${m.visit}, ${hash}, ${at}::timestamp, ${at}::timestamp, 1, 0,
        ${m.path}, ${m.path}, ${m.path}, ${arrival.referrer}, ${arrival.source.slice(0, 100)}, ${arrival.medium.slice(0, 40)},
        ${arrival.campaign}, ${device.deviceType}, ${device.os}, ${device.browser}, ${country}, ${language}
      WHERE NOT EXISTS (SELECT 1 FROM existing)
      ON CONFLICT (key) DO NOTHING
      RETURNING id
    ), visit AS (
      SELECT id FROM existing UNION ALL SELECT id FROM created
    ), page AS (
      INSERT INTO "SitePageView" (id, "visitId", path, seconds, "createdAt")
      SELECT ${m.pv}, id, ${m.path}, 0, ${at}::timestamp FROM visit
      ON CONFLICT (id) DO NOTHING
      RETURNING "visitId"
    )
    UPDATE "SiteVisit"
    SET pageviews = pageviews + 1, "exitPath" = ${m.path}, "currentPath" = ${m.path}, "lastSeenAt" = ${at}::timestamp
    WHERE id IN (SELECT "visitId" FROM page)
      AND id IN (SELECT id FROM existing)
      AND pageviews < ${MAX_VIEWS_PER_VISIT}`;
}

/**
 * Engaged seconds on one page (the heartbeat, or the rest when the page is
 * left). The view id and the visit key are both random and must match, so
 * only the tab that saw the page can add time to it.
 */
async function addTime(m: Extract<TrackMessage, { type: "time" }>, now: Date): Promise<void> {
  const at = utc(now);
  await prisma.$executeRaw`
    WITH page AS (
      UPDATE "SitePageView" AS p
      SET seconds = p.seconds + ${m.s}
      FROM "SiteVisit" AS v
      WHERE p.id = ${m.pv} AND v.id = p."visitId" AND v.key = ${m.visit}
        AND p.seconds + ${m.s} <= ${MAX_SECONDS_PER_VIEW}
      RETURNING p."visitId"
    )
    UPDATE "SiteVisit"
    SET "engagedSeconds" = "engagedSeconds" + ${m.s}, "lastSeenAt" = ${at}::timestamp
    WHERE id IN (SELECT "visitId" FROM page)`;
}
