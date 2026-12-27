import os from "node:os";
import path from "node:path";
import { statfs } from "node:fs/promises";
import { requirePlatformAdmin } from "@/lib/admin-guard";
import { readJobs } from "@/lib/cron-jobs";
import { log } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { percentile, ROUTE_GROUPS } from "@/lib/response-times";
import { diskStatus } from "@/lib/storage";

// Read side of the admin System page: the scheduled jobs, the server Cue runs
// on, its disks and database, and what failed in the last day. Everything is
// read fresh on each visit and in parallel, and each part fails on its own so
// one unreadable number never blanks the page.

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/**
 * The release this process runs, from its folder name. cue-deploy puts each
 * build in /srv/cue/releases/<yyyymmdd>-<hhmmss>-<sha7> (UTC) and starts it
 * there, so the working directory names the commit and when it went out.
 */
function release(): { name: string; commit: string | null; deployedAt: Date | null } {
  const name = path.basename(process.cwd());
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-([0-9a-f]{7,40})$/.exec(name);
  if (!m) return { name: "local", commit: null, deployedAt: null };
  const [, y, mo, d, h, mi, s, sha] = m;
  return { name, commit: sha, deployedAt: new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s)) };
}

/** Free and total space of the file system holding `at`, or null if unreadable. */
async function space(at: string): Promise<{ freeBytes: number; totalBytes: number } | null> {
  try {
    const fs = await statfs(at);
    return { freeBytes: fs.bavail * fs.bsize, totalBytes: fs.blocks * fs.bsize };
  } catch (e) {
    log.error("system", "can't read free space", { path: at, err: e });
    return null;
  }
}

function serverInfo() {
  const load = os.loadavg();
  return {
    release: release(),
    node: process.version,
    platform: `${os.type()} ${os.release()}`,
    hostname: os.hostname(),
    processUptimeSec: process.uptime(),
    serverUptimeSec: os.uptime(),
    // Windows has no load average (always zeros); only a dev machine runs there.
    load: process.platform === "win32" ? null : load,
    cpus: os.availableParallelism(),
    memory: { totalBytes: os.totalmem(), freeBytes: os.freemem(), rssBytes: process.memoryUsage().rss },
  };
}

/** Postgres's own view of the database. Any part it won't share comes back null. */
async function databaseInfo() {
  const safe = <T>(p: Promise<T>) =>
    p.catch((e) => {
      log.error("system", "database stat failed", { err: e });
      return null;
    });
  const [version, size, tables, connections, maxConnections] = await Promise.all([
    safe(prisma.$queryRaw<{ v: string }[]>`SELECT current_setting('server_version') AS v`),
    safe(prisma.$queryRaw<{ bytes: bigint }[]>`SELECT pg_database_size(current_database())::bigint AS bytes`),
    safe(
      prisma.$queryRaw<{ name: string; bytes: bigint; rows: bigint }[]>`
        SELECT c.relname AS name, pg_total_relation_size(c.oid)::bigint AS bytes, c.reltuples::bigint AS rows
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'r' AND n.nspname = 'public'
        ORDER BY 2 DESC LIMIT 10`,
    ),
    safe(
      prisma.$queryRaw<{ state: string | null; n: number }[]>`
        SELECT state, COUNT(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() GROUP BY state`,
    ),
    safe(prisma.$queryRaw<{ v: string }[]>`SELECT current_setting('max_connections') AS v`),
  ]);
  return {
    version: version?.[0]?.v ?? null,
    sizeBytes: size?.[0] ? Number(size[0].bytes) : null,
    tables:
      tables?.map((t) => ({
        name: t.name,
        bytes: Number(t.bytes),
        // -1 until the table is first analysed: unknown, not empty.
        rows: Number(t.rows) >= 0 ? Number(t.rows) : null,
      })) ?? null,
    connections: connections
      ? {
          total: connections.reduce((t, c) => t + c.n, 0),
          active: connections.find((c) => c.state === "active")?.n ?? 0,
          idle: connections.find((c) => c.state === "idle")?.n ?? 0,
          max: maxConnections?.[0] ? Number(maxConnections[0].v) : null,
        }
      : null,
  };
}

/** What went wrong in the last 24 hours, each with where to look. */
async function lastDay(now: Date) {
  const dayAgo = new Date(now.getTime() - DAY);
  const [failedTargets, failedRuns, failedEmails, failedCampaigns] = await Promise.all([
    // Same measure as the Overview's "Failed" tile: posts due in the last day.
    prisma.postTarget.count({ where: { status: "FAILED", post: { scheduledAt: { gte: dayAgo, lte: now } } } }),
    prisma.automationRun.findMany({
      where: { status: "FAILED", updatedAt: { gte: dayAgo } },
      select: { rule: { select: { client: { select: { workspace: { select: { id: true, name: true } } } } } } },
      take: 500,
    }),
    // A send keeps no time of its failure, so count failed emails in
    // campaigns that were working in the last day.
    prisma.mailerSend.count({ where: { status: "FAILED", campaign: { updatedAt: { gte: dayAgo } } } }),
    prisma.mailerCampaign.count({ where: { status: "FAILED", updatedAt: { gte: dayAgo } } }),
  ]);
  // Failed automation runs by workspace, so each links to the one to open.
  const byWorkspace = new Map<string, { id: string; name: string; count: number }>();
  for (const r of failedRuns) {
    const w = r.rule.client.workspace;
    const row = byWorkspace.get(w.id) ?? { ...w, count: 0 };
    row.count++;
    byWorkspace.set(w.id, row);
  }
  return {
    failedTargets,
    failedRuns: failedRuns.length,
    failedRunsByWorkspace: [...byWorkspace.values()].sort((a, b) => b.count - a.count).slice(0, 5),
    failedEmails,
    failedCampaigns,
  };
}

export async function getSystemPage() {
  await requirePlatformAdmin();
  const now = new Date();
  const [jobs, rootDisk, mediaDisk, database, failures] = await Promise.all([
    readJobs(now),
    // The root file system: the OS, the app, Postgres and the logs.
    space(process.platform === "win32" ? path.parse(process.cwd()).root : "/"),
    diskStatus(),
    databaseInfo(),
    lastDay(now),
  ]);

  return {
    now,
    jobs,
    server: serverInfo(),
    rootDisk,
    mediaDisk,
    database,
    failures,
  };
}

/** The periods to choose from under Response times. `step` is the hours in one bar of the chart: enough of them for a p95 on a quiet day. */
export const RESPONSE_RANGES = [
  { key: "24h", label: "24 hours", hours: 24, step: 3, per: "3 hours" },
  { key: "7d", label: "7 days", hours: 7 * 24, step: 6, per: "6 hours" },
  { key: "30d", label: "30 days", hours: 30 * 24, step: 24, per: "day" },
];

/**
 * How long Cue took to answer in the last `hours`: each kind of request, and
 * the app's pages step by step. Null if it can't be read. Not part of
 * getSystemPage, which the admin app on phones gets as it is.
 */
export async function getResponseTimes({ hours, step }: { hours: number; step: number }) {
  await requirePlatformAdmin();
  const end = Math.floor(Date.now() / HOUR) * HOUR + HOUR;
  const start = end - hours * HOUR;
  const from = new Date(start).toISOString().slice(0, -1);
  try {
    const rows = await prisma.$queryRaw<
      { routeGroup: string; slot: number; bucket: number; count: number; errors: number; aborted: number }[]
    >`
      SELECT "routeGroup", floor(extract(epoch FROM "hour" - ${from}::timestamp) / ${step * 3600}::int)::int AS slot, "bucket",
             SUM("count")::int AS "count", SUM("errors")::int AS "errors", SUM("aborted")::int AS "aborted"
      FROM "ResponseTime" WHERE "hour" >= ${from}::timestamp
      GROUP BY 1, 2, 3 ORDER BY "bucket"`;
    const summary = (some: typeof rows) => ({
      p50: percentile(some, 50),
      p95: percentile(some, 95),
      p99: percentile(some, 99),
      requests: some.reduce((sum, r) => sum + r.count, 0),
      errors: some.reduce((sum, r) => sum + r.errors, 0),
      aborted: some.reduce((sum, r) => sum + r.aborted, 0),
    });
    return {
      groups: ROUTE_GROUPS.map((g) => ({ ...g, ...summary(rows.filter((r) => r.routeGroup === g.name)) })),
      appPages: Array.from({ length: hours / step }, (_, slot) => ({
        from: new Date(start + slot * step * HOUR),
        to: new Date(start + (slot + 1) * step * HOUR),
        ...summary(rows.filter((r) => r.routeGroup === "app" && r.slot === slot)),
      })),
    };
  } catch (e) {
    log.error("system", "can't read the response times", { err: e });
    return null;
  }
}
