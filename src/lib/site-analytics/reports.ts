import { after } from "next/server";
import { notFound } from "next/navigation";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requirePlatformAdmin } from "@/lib/admin-guard";
import { BILLING_ENDED, BILLING_GRANTING } from "@/lib/billing";
import { PAGE_SIZE } from "@/lib/admin-data";
import { log } from "@/lib/log";

// Read side of Cue's own analytics (/admin/analytics). Every loader checks for
// a platform admin itself. Days are Indian days (UTC+5:30); the timestamps
// are stored in UTC, so a day is `+ interval '330 minutes'`.

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const IST_OFFSET = 330 * MIN;
/** Seen in the last this-long counts as "on the site now". */
export const LIVE_WINDOW_MS = 2 * MIN;
/** Visits are deleted after this long. */
const KEEP_DAYS = 400;
const CLEANUP_EVERY_MS = 6 * 60 * MIN;

export const RANGES = {
  today: { label: "Today", days: 1 },
  "7d": { label: "7 days", days: 7 },
  "30d": { label: "30 days", days: 30 },
  "90d": { label: "90 days", days: 90 },
} as const;
export type RangeKey = keyof typeof RANGES;

export function rangeKeyOf(raw: string | undefined): RangeKey {
  return raw && raw in RANGES ? (raw as RangeKey) : "7d";
}

type Span = { from: Date; to: Date };

/** Midnight in India at the start of the day `date` falls in, as a UTC instant. */
function istMidnight(date: Date): Date {
  const shifted = date.getTime() + IST_OFFSET;
  return new Date(shifted - (shifted % DAY) - IST_OFFSET);
}

function istDayOf(date: Date): string {
  return new Date(date.getTime() + IST_OFFSET).toISOString().slice(0, 10);
}

/**
 * The range so far (today back to the first day, up to now) and the same
 * stretch the period before: "today" against yesterday up to this time.
 */
function spans(key: RangeKey, now = new Date()) {
  const { days } = RANGES[key];
  const from = new Date(istMidnight(now).getTime() - (days - 1) * DAY);
  const current: Span = { from, to: now };
  const previous: Span = { from: new Date(from.getTime() - days * DAY), to: new Date(now.getTime() - days * DAY) };
  const dayList = Array.from({ length: days }, (_, i) => istDayOf(new Date(from.getTime() + i * DAY)));
  return { current, previous, days: dayList };
}

const istDay = (column: Prisma.Sql) => Prisma.sql`to_char(${column} + interval '330 minutes', 'YYYY-MM-DD')`;
/** One page and under 10 seconds of attention, as GA4 counts a visit that didn't engage. */
const BOUNCED = Prisma.sql`(pageviews <= 1 AND "engagedSeconds" < 10)`;
/**
 * A time as the UTC timestamp the columns hold. Passing a Date would compare
 * as timestamptz, which reads the columns in the database session's time
 * zone and shifts every range by it wherever that isn't UTC.
 */
const ts = (date: Date) => Prisma.sql`${date.toISOString().slice(0, -1)}::timestamp`;
const visitsIn = (s: Span) => Prisma.sql`"startedAt" >= ${ts(s.from)} AND "startedAt" < ${ts(s.to)}`;

type Totals = {
  visits: number;
  visitors: number;
  pageviews: number;
  engaged: number;
  bounced: number;
};

async function totals(span: Span): Promise<Totals> {
  const [row] = await prisma.$queryRaw<Totals[]>`
    SELECT COUNT(*)::int AS visits,
           COALESCE(SUM(pageviews), 0)::int AS pageviews,
           COALESCE(SUM("engagedSeconds"), 0)::int AS engaged,
           (COUNT(*) FILTER (WHERE ${BOUNCED}))::int AS bounced,
           -- Distinct per day, then added up: the hash changes every day.
           (SELECT COALESCE(SUM(n), 0)::int FROM (
              SELECT COUNT(DISTINCT "visitorHash") AS n FROM "SiteVisit"
              WHERE ${visitsIn(span)} GROUP BY ${istDay(Prisma.sql`"startedAt"`)}
           ) d) AS visitors
    FROM "SiteVisit" WHERE ${visitsIn(span)}`;
  return row;
}

function summarize(t: Totals) {
  return {
    visits: t.visits,
    visitors: t.visitors,
    pageviews: t.pageviews,
    pagesPerVisit: t.visits ? t.pageviews / t.visits : 0,
    avgSeconds: t.visits ? Math.round(t.engaged / t.visits) : 0,
    bounceRate: t.visits ? t.bounced / t.visits : null,
  };
}
export type Summary = ReturnType<typeof summarize>;

export type BreakdownRow = { label: string | null; visits: number; bounced: number; avgSeconds: number };

/** Visit-level breakdowns. Fixed column names only: nothing from the request reaches the SQL text. */
const DIMENSIONS = {
  landing: Prisma.sql`"landingPath"`,
  exit: Prisma.sql`"exitPath"`,
  device: Prisma.sql`"deviceType"`,
  browser: Prisma.sql`browser`,
  os: Prisma.sql`os`,
  country: Prisma.sql`country`,
  referrer: Prisma.sql`referrer`,
} as const;

function breakdown(dimension: keyof typeof DIMENSIONS, span: Span, limit = 10, onlySet = false) {
  const col = DIMENSIONS[dimension];
  return prisma.$queryRaw<BreakdownRow[]>`
    SELECT ${col} AS label, COUNT(*)::int AS visits,
           (COUNT(*) FILTER (WHERE ${BOUNCED}))::int AS bounced,
           COALESCE(AVG("engagedSeconds"), 0)::float AS "avgSeconds"
    FROM "SiteVisit"
    WHERE ${visitsIn(span)} ${onlySet ? Prisma.sql`AND ${col} IS NOT NULL` : Prisma.empty}
    GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ${limit}`;
}

export async function getAnalytics({ range, page = 1 }: { range: RangeKey; page?: number }) {
  await requirePlatformAdmin();
  const { current, previous, days } = spans(range);
  const p = Math.max(1, Math.floor(page));
  const where = { startedAt: { gte: current.from, lt: current.to } };

  const [
    now,
    before,
    daily,
    [funnel],
    signups,
    paid,
    sources,
    campaigns,
    topPages,
    landing,
    exits,
    devices,
    browsers,
    systems,
    countries,
    referrers,
    recentTotal,
    recent,
  ] = await Promise.all([
    totals(current),
    totals(previous),
    prisma.$queryRaw<{ day: string; visits: number; visitors: number; pageviews: number }[]>`
      SELECT ${istDay(Prisma.sql`"startedAt"`)} AS day, COUNT(*)::int AS visits,
             COUNT(DISTINCT "visitorHash")::int AS visitors, COALESCE(SUM(pageviews), 0)::int AS pageviews
      FROM "SiteVisit" WHERE ${visitsIn(current)} GROUP BY 1`,
    prisma.$queryRaw<{ visits: number; pricing: number; login: number }[]>`
      SELECT COUNT(*)::int AS visits,
             (COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM "SitePageView" p WHERE p."visitId" = v.id AND p.path = '/pricing')))::int AS pricing,
             (COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM "SitePageView" p WHERE p."visitId" = v.id AND p.path = '/login')))::int AS login
      FROM "SiteVisit" v WHERE ${visitsIn(current)}`,
    prisma.user.count({ where: { createdAt: { gte: current.from, lt: current.to } } }),
    // Paying now, or paid once and since ended (a start date means a payment
    // went through; one abandoned at checkout never gets one).
    prisma.subscription.count({
      where: {
        createdAt: { gte: current.from, lt: current.to },
        OR: [
          { status: { in: [...BILLING_GRANTING] } },
          { status: { in: [...BILLING_ENDED] }, currentStart: { not: null } },
        ],
      },
    }),
    prisma.$queryRaw<(BreakdownRow & { medium: string })[]>`
      SELECT source AS label, medium, COUNT(*)::int AS visits,
             (COUNT(*) FILTER (WHERE ${BOUNCED}))::int AS bounced,
             COALESCE(AVG("engagedSeconds"), 0)::float AS "avgSeconds"
      FROM "SiteVisit" WHERE ${visitsIn(current)}
      GROUP BY 1, 2 ORDER BY 3 DESC, 1 LIMIT 15`,
    prisma.$queryRaw<(BreakdownRow & { source: string; medium: string })[]>`
      SELECT campaign AS label, source, medium, COUNT(*)::int AS visits,
             (COUNT(*) FILTER (WHERE ${BOUNCED}))::int AS bounced,
             COALESCE(AVG("engagedSeconds"), 0)::float AS "avgSeconds"
      FROM "SiteVisit" WHERE ${visitsIn(current)} AND campaign IS NOT NULL
      GROUP BY 1, 2, 3 ORDER BY 4 DESC, 1 LIMIT 15`,
    prisma.$queryRaw<{ path: string; views: number; visits: number; avgSeconds: number }[]>`
      SELECT path, COUNT(*)::int AS views, COUNT(DISTINCT "visitId")::int AS visits,
             COALESCE(AVG(seconds), 0)::float AS "avgSeconds"
      FROM "SitePageView" WHERE "createdAt" >= ${ts(current.from)} AND "createdAt" < ${ts(current.to)}
      GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 15`,
    breakdown("landing", current),
    breakdown("exit", current),
    breakdown("device", current),
    breakdown("browser", current),
    breakdown("os", current),
    breakdown("country", current, 12),
    breakdown("referrer", current, 15, true),
    prisma.siteVisit.count({ where }),
    prisma.siteVisit.findMany({
      where,
      orderBy: { startedAt: "desc" },
      skip: (p - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: {
        id: true,
        startedAt: true,
        lastSeenAt: true,
        pageviews: true,
        engagedSeconds: true,
        landingPath: true,
        exitPath: true,
        source: true,
        medium: true,
        deviceType: true,
        country: true,
      },
    }),
  ]);

  const byDay = new Map(daily.map((d) => [d.day, d]));
  const series = (key: "visits" | "visitors" | "pageviews") => days.map((d) => byDay.get(d)?.[key] ?? 0);

  return {
    range,
    days,
    now: summarize(now),
    before: summarize(before),
    avgPageSeconds: now.pageviews ? Math.round(now.engaged / now.pageviews) : null,
    trend: { visits: series("visits"), visitors: series("visitors"), pageviews: series("pageviews") },
    funnel: { visits: funnel.visits, pricing: funnel.pricing, login: funnel.login, signups, paid },
    sources,
    campaigns,
    topPages,
    landing,
    exits,
    devices,
    browsers,
    systems,
    countries,
    referrers,
    recent: { rows: recent, total: recentTotal, page: p },
  };
}

export type LiveVisit = {
  id: string;
  currentPath: string | null;
  source: string;
  medium: string;
  deviceType: string | null;
  country: string | null;
  pageviews: number;
  startedAt: string;
  lastSeenAt: string;
};

/** Visits with a page or a heartbeat in the last two minutes. */
export async function getLiveVisits(): Promise<LiveVisit[]> {
  await requirePlatformAdmin();
  const rows = await prisma.siteVisit.findMany({
    where: { lastSeenAt: { gte: new Date(Date.now() - LIVE_WINDOW_MS) } },
    orderBy: { lastSeenAt: "desc" },
    take: 50,
    select: {
      id: true,
      currentPath: true,
      source: true,
      medium: true,
      deviceType: true,
      country: true,
      pageviews: true,
      startedAt: true,
      lastSeenAt: true,
    },
  });
  // Plain strings, so the same shape goes to the page and the polling route.
  return rows.map((r) => ({ ...r, startedAt: r.startedAt.toISOString(), lastSeenAt: r.lastSeenAt.toISOString() }));
}

/** One visit with its pages in order, for /admin/analytics/visits/[id]. */
export async function getSiteVisit(id: string) {
  await requirePlatformAdmin();
  const visit = await prisma.siteVisit.findUnique({
    where: { id },
    select: {
      id: true,
      startedAt: true,
      lastSeenAt: true,
      pageviews: true,
      engagedSeconds: true,
      landingPath: true,
      exitPath: true,
      referrer: true,
      source: true,
      medium: true,
      campaign: true,
      deviceType: true,
      os: true,
      browser: true,
      country: true,
      language: true,
      pageViews: { orderBy: { createdAt: "asc" }, select: { id: true, path: true, seconds: true, createdAt: true } },
    },
  });
  if (!visit) notFound();
  return visit;
}

let lastCleanup = 0;

/**
 * Deletes visits older than KEEP_DAYS (their pages go with them), after the
 * page has been sent, at most every six hours per server process.
 */
export async function scheduleAnalyticsCleanup() {
  await requirePlatformAdmin();
  if (Date.now() - lastCleanup < CLEANUP_EVERY_MS) return;
  lastCleanup = Date.now();
  after(async () => {
    try {
      const cutoff = new Date(Date.now() - KEEP_DAYS * DAY);
      await prisma.siteVisit.deleteMany({ where: { startedAt: { lt: cutoff } } });
    } catch (error) {
      lastCleanup = 0;
      log.error("analytics", "clean-up failed", { err: error instanceof Error ? error.message : error });
    }
  });
}
