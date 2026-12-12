import os from "node:os";
import path from "node:path";
import { statfs } from "node:fs/promises";
import { prisma } from "@/lib/prisma";
import { requirePlatformAdmin } from "@/lib/admin-guard";
import { diskStatus } from "@/lib/storage";

// Read side of the admin System page: the scheduled jobs, the server Cue runs
// on, its disks and database, and what failed in the last day. Everything is
// read fresh on each visit and in parallel, and each part fails on its own so
// one unreadable number never blanks the page.

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

/**
 * Every scheduled job that writes a CronHeartbeat, with how often it runs.
 * The schedule is the systemd timers in ops/oracle-vm/06-cron.sh (same as
 * the pg_cron jobs before them); keep the two in step.
 */
export const CRON_JOBS = [
  { name: "publish", label: "Publisher", everyMs: 5 * MIN, about: "Publishes posts that are due (POST /api/cron/publish)." },
  { name: "mailer", label: "Mailer", everyMs: 1 * MIN, about: "Sends queued campaign emails (POST /api/cron/mailer)." },
  { name: "automations", label: "Instagram automations", everyMs: 5 * MIN, about: "Checks comments behind Meta's webhooks (POST /api/cron/automations)." },
  { name: "reply-desk", label: "Reply Desk", everyMs: 5 * MIN, about: "Reads new comments into the inbox (POST /api/cron/reply-desk)." },
  { name: "media-retention", label: "Video clean-up", everyMs: 60 * MIN, about: "Deletes videos 7 days after they go live (POST /api/cron/media-retention)." },
] as const;

/** Silence past this many intervals means the timer (or the app) has stopped. */
const LATE_AFTER_INTERVALS = 3;

export type JobState = "running" | "late" | "failed" | "never";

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
    console.error(`[system] can't read free space of ${at}:`, e);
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
      console.error("[system] database stat failed:", e);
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
  const [heartbeats, rootDisk, mediaDisk, database, failures] = await Promise.all([
    prisma.cronHeartbeat.findMany({ orderBy: { name: "asc" } }),
    // The root file system: the OS, the app, Postgres and the logs.
    space(process.platform === "win32" ? path.parse(process.cwd()).root : "/"),
    diskStatus(),
    databaseInfo(),
    lastDay(now),
  ]);

  const known = new Set<string>(CRON_JOBS.map((j) => j.name));
  const jobs = [
    ...CRON_JOBS.map((j) => ({ ...j, heartbeat: heartbeats.find((h) => h.name === j.name) ?? null })),
    // A heartbeat from a job this list doesn't know yet: shown, but its
    // schedule is unknown, so it can only be judged on its last result.
    ...heartbeats
      .filter((h) => !known.has(h.name))
      .map((h) => ({ name: h.name, label: h.name, everyMs: null, about: "Not in the list of known jobs.", heartbeat: h })),
  ].map((j) => {
    const hb = j.heartbeat;
    const state: JobState = !hb
      ? "never"
      : !hb.ok
        ? "failed"
        : j.everyMs !== null && now.getTime() - hb.lastRunAt.getTime() > LATE_AFTER_INTERVALS * j.everyMs
          ? "late"
          : "running";
    return { ...j, state };
  });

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
