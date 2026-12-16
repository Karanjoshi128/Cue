import { notFound } from "next/navigation";
import { Prisma, type Plan, type Platform, type TargetStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requirePlatformAdmin } from "@/lib/admin-guard";
import { getWorkspaceUsage } from "@/lib/plans";
import { getPlatformSettings } from "@/lib/platform-settings";
import { getPlanPricesFresh } from "@/lib/plan-prices";
import { paymentsConfigured } from "@/lib/razorpay";
import { platformAdminEmails } from "@/lib/platform-admin";
import { AUDIT_GROUPS, type AuditGroup } from "@/lib/admin-audit";
import { MAX_ATTEMPTS, staleProcessingWhere } from "@/lib/publish";
import { diskStatus, r2Usage, storeBases, type CueStore } from "@/lib/storage";

// Read side of the platform admin panel. Every loader checks for a platform
// admin itself (not just the layout), and selects fields explicitly so tokens
// and secrets never reach a page.

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
export const PAGE_SIZE = 25;
/** A due post the publisher hasn't taken after this long is "overdue". */
const OVERDUE_AFTER_MS = 10 * MIN;
/** A claimed target older than this belongs to a run that died. */
export const STUCK_AFTER_MS = 10 * MIN;
/** The publisher runs every 5 minutes; silence past this is a problem. */
export const HEARTBEAT_STALE_MS = 15 * MIN;

function pageOf(page: number | undefined) {
  const p = Math.max(1, Math.floor(page ?? 1));
  return { skip: (p - 1) * PAGE_SIZE, take: PAGE_SIZE, page: p };
}

function startOfMonthUtc(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

export async function getAdminOverview() {
  await requirePlatformAdmin();
  const now = new Date();
  const dayAgo = new Date(now.getTime() - DAY);
  const weekAgo = new Date(now.getTime() - 7 * DAY);
  const dayAhead = new Date(now.getTime() + DAY);
  const twoWeeksAgo = new Date(now.getTime() - 14 * DAY);

  const [
    workspaces,
    suspended,
    users,
    banned,
    clients,
    accounts,
    newWorkspaces,
    newUsers,
    prevWorkspaces,
    prevUsers,
    published24,
    failed24,
    upcoming24,
    overdue,
    stuck,
    heartbeat,
    settings,
    byPlatform,
    recentWorkspaces,
    recentAudit,
    accountRows,
    retentionFailing,
  ] = await Promise.all([
    prisma.workspace.count(),
    prisma.workspace.count({ where: { suspendedAt: { not: null } } }),
    prisma.user.count(),
    prisma.user.count({ where: { bannedAt: { not: null } } }),
    prisma.client.count(),
    prisma.socialAccount.count(),
    prisma.workspace.count({ where: { createdAt: { gte: weekAgo } } }),
    prisma.user.count({ where: { createdAt: { gte: weekAgo } } }),
    prisma.workspace.count({ where: { createdAt: { gte: twoWeeksAgo, lt: weekAgo } } }),
    prisma.user.count({ where: { createdAt: { gte: twoWeeksAgo, lt: weekAgo } } }),
    prisma.postTarget.count({ where: { status: "PUBLISHED", publishedAt: { gte: dayAgo } } }),
    prisma.postTarget.count({
      where: { status: "FAILED", post: { scheduledAt: { gte: dayAgo, lte: now } } },
    }),
    prisma.postTarget.count({
      where: {
        status: "SCHEDULED",
        post: { scheduledAt: { gt: now, lte: dayAhead }, status: { in: ["SCHEDULED", "PUBLISHING"] } },
      },
    }),
    prisma.postTarget.count({ where: overdueWhere(now, true) }),
    prisma.postTarget.count({ where: stuckWhere(now) }),
    prisma.cronHeartbeat.findUnique({ where: { name: "publish" } }),
    getPlatformSettings(),
    prisma.postTarget.groupBy({
      by: ["platform", "status"],
      where: {
        status: { in: ["PUBLISHED", "FAILED"] },
        post: { scheduledAt: { gte: weekAgo, lte: now } },
      },
      _count: { _all: true },
    }),
    prisma.workspace.findMany({
      orderBy: { createdAt: "desc" },
      take: 5,
      select: {
        id: true,
        name: true,
        createdAt: true,
        memberships: {
          select: { user: { select: { email: true } } },
          orderBy: [{ role: "asc" }, { createdAt: "asc" }],
          take: 1,
        },
      },
    }),
    prisma.adminAuditLog.findMany({ orderBy: { createdAt: "desc" }, take: 6 }),
    loadAccounts(),
    prisma.mediaAsset.count({ where: { removedAt: null, removalError: { not: null } } }),
  ]);
  const trend = await dailyTrend(now);

  const platforms = (["LINKEDIN", "INSTAGRAM", "YOUTUBE"] as Platform[]).map((platform) => {
    const count = (status: TargetStatus) =>
      byPlatform.find((r) => r.platform === platform && r.status === status)?._count._all ?? 0;
    const published = count("PUBLISHED");
    const failed = count("FAILED");
    return { platform, published, failed, total: published + failed };
  });

  return {
    totals: { workspaces, suspended, users, banned, clients, accounts },
    signups: { workspaces: newWorkspaces, users: newUsers, prevWorkspaces, prevUsers },
    // What someone should look at, each linking to where it's fixed.
    attention: {
      accounts: accountRows.filter((r) => needsAttention(r.health)).length,
      retentionFailing,
    },
    posts: { published24, failed24, upcoming24 },
    publisher: {
      heartbeat,
      stale: !heartbeat || now.getTime() - heartbeat.lastRunAt.getTime() > HEARTBEAT_STALE_MS,
      overdue,
      stuck,
      paused: settings.publishingPaused,
    },
    platforms,
    trend,
    recentWorkspaces: recentWorkspaces.map((w) => ({
      id: w.id,
      name: w.name,
      createdAt: w.createdAt,
      owner: w.memberships[0]?.user.email ?? null,
    })),
    recentAudit: await withWorkspaceNames(recentAudit),
  };
}

export const TREND_DAYS = 14;

/**
 * Per-day counts for the Overview's small trend lines: the last TREND_DAYS
 * UTC days, oldest first, today (so far) last. Days with nothing are 0.
 */
async function dailyTrend(now: Date) {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const start = new Date(today - (TREND_DAYS - 1) * DAY);
  const days = Array.from({ length: TREND_DAYS }, (_, i) => new Date(start.getTime() + i * DAY).toISOString().slice(0, 10));
  type Row = { day: string; n: number };
  const [workspaces, users, published, failed] = await Promise.all([
    prisma.$queryRaw<Row[]>`
      SELECT to_char(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day, COUNT(*)::int AS n
      FROM "Workspace" WHERE "createdAt" >= ${start} GROUP BY 1`,
    prisma.$queryRaw<Row[]>`
      SELECT to_char(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day, COUNT(*)::int AS n
      FROM "User" WHERE "createdAt" >= ${start} GROUP BY 1`,
    prisma.$queryRaw<Row[]>`
      SELECT to_char(date_trunc('day', "publishedAt"), 'YYYY-MM-DD') AS day, COUNT(*)::int AS n
      FROM "PostTarget" WHERE status = 'PUBLISHED' AND "publishedAt" >= ${start} GROUP BY 1`,
    // Failures by the day they were due, as on the tile.
    prisma.$queryRaw<Row[]>`
      SELECT to_char(date_trunc('day', p."scheduledAt"), 'YYYY-MM-DD') AS day, COUNT(*)::int AS n
      FROM "PostTarget" t JOIN "Post" p ON p.id = t."postId"
      WHERE t.status = 'FAILED' AND p."scheduledAt" >= ${start} AND p."scheduledAt" <= ${now} GROUP BY 1`,
  ]);
  const series = (rows: Row[]) => days.map((d) => rows.find((r) => r.day === d)?.n ?? 0);
  return { days, workspaces: series(workspaces), users: series(users), published: series(published), failed: series(failed) };
}

/** Audit rows with the name of the workspace each one is about (null once deleted). */
async function withWorkspaceNames<T extends { workspaceId: string | null }>(rows: T[]) {
  const ids = [...new Set(rows.map((r) => r.workspaceId).filter(Boolean) as string[])];
  const names = ids.length
    ? await prisma.workspace.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })
    : [];
  return rows.map((r) => ({ ...r, workspaceName: names.find((n) => n.id === r.workspaceId)?.name ?? null }));
}

// ---------------------------------------------------------------------------
// Workspaces
// ---------------------------------------------------------------------------

export const WORKSPACE_SORTS = ["newest", "oldest", "name", "members", "clients"] as const;
export type WorkspaceSort = (typeof WORKSPACE_SORTS)[number];

const WORKSPACE_ORDER: Record<WorkspaceSort, Prisma.WorkspaceOrderByWithRelationInput[]> = {
  newest: [{ createdAt: "desc" }],
  oldest: [{ createdAt: "asc" }],
  name: [{ name: "asc" }],
  members: [{ memberships: { _count: "desc" } }, { createdAt: "desc" }],
  clients: [{ clients: { _count: "desc" } }, { createdAt: "desc" }],
};

export async function listWorkspaces(opts: {
  q?: string;
  status?: "active" | "suspended" | "deleting";
  plan?: Plan;
  sort?: WorkspaceSort;
  page?: number;
  /** For CSV export: every match, no paging. */
  all?: boolean;
}) {
  await requirePlatformAdmin();
  const q = opts.q?.trim();
  // Search and plan narrow the list; the status tabs then count within it.
  const base: Prisma.WorkspaceWhereInput = {
    ...(q && {
      OR: [
        { name: { contains: q, mode: "insensitive" } },
        { id: q },
        // Anyone with access, not only people whose active workspace it is.
        { memberships: { some: { user: { email: { contains: q.toLowerCase() } } } } },
      ],
    }),
    ...(opts.plan && { plan: opts.plan }),
  };
  const where: Prisma.WorkspaceWhereInput = {
    ...base,
    ...(opts.status === "suspended" && { suspendedAt: { not: null } }),
    ...(opts.status === "active" && { suspendedAt: null }),
    ...(opts.status === "deleting" && { deleteAt: { not: null } }),
  };
  const { skip, take, page } = opts.all ? { skip: 0, take: 5000, page: 1 } : pageOf(opts.page);
  const [total, rows, all, suspendedCount, deletingCount] = await Promise.all([
    prisma.workspace.count({ where }),
    prisma.workspace.findMany({
      where,
      orderBy: WORKSPACE_ORDER[opts.sort ?? "newest"],
      skip,
      take,
      select: {
        id: true,
        name: true,
        plan: true,
        createdAt: true,
        suspendedAt: true,
        deleteAt: true,
        storage: { select: { provider: true } },
        memberships: {
          select: { user: { select: { email: true } } },
          orderBy: [{ role: "asc" }, { createdAt: "asc" }],
          take: 1,
        },
        _count: { select: { memberships: true, clients: true } },
      },
    }),
    prisma.workspace.count({ where: base }),
    prisma.workspace.count({ where: { ...base, suspendedAt: { not: null } } }),
    prisma.workspace.count({ where: { ...base, deleteAt: { not: null } } }),
  ]);

  const ids = rows.map((r) => r.id);
  const [seen, posts] = ids.length
    ? await Promise.all([
        // Most recent activity of anyone with access to the workspace.
        prisma.$queryRaw<{ workspaceId: string; at: Date | null }[]>`
          SELECT m."workspaceId", MAX(u."lastSeenAt") AS at
          FROM "Membership" m JOIN "User" u ON u.id = m."userId"
          WHERE m."workspaceId" = ANY(${ids})
          GROUP BY m."workspaceId"`,
        prisma.$queryRaw<{ workspaceId: string; n: number }[]>`
          SELECT c."workspaceId", COUNT(*)::int AS n
          FROM "Post" p JOIN "Client" c ON c.id = p."clientId"
          WHERE p."createdAt" >= ${startOfMonthUtc()} AND c."workspaceId" = ANY(${ids})
          GROUP BY c."workspaceId"`,
      ])
    : [[], []];

  return {
    total,
    page,
    // Waiting to be deleted is a kind of suspended, so it's counted in both.
    counts: { all, active: all - suspendedCount, suspended: suspendedCount, deleting: deletingCount },
    rows: rows.map((r) => ({
      id: r.id,
      name: r.name,
      plan: r.plan,
      createdAt: r.createdAt,
      suspended: !!r.suspendedAt,
      deleteAt: r.deleteAt,
      owner: r.memberships[0]?.user.email ?? null,
      members: r._count.memberships,
      clients: r._count.clients,
      storage: r.storage?.provider ?? null,
      lastSeenAt: seen.find((s) => s.workspaceId === r.id)?.at ?? null,
      postsThisMonth: posts.find((p) => p.workspaceId === r.id)?.n ?? 0,
    })),
  };
}

export async function getWorkspaceDetail(id: string) {
  await requirePlatformAdmin();
  const ws = await prisma.workspace.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      plan: true,
      createdAt: true,
      suspendedAt: true,
      suspendedReason: true,
      deleteAt: true,
      disabledFeatures: true,
      earlyFeatures: true,
      memberships: {
        orderBy: [{ role: "asc" }, { createdAt: "asc" }],
        select: {
          role: true,
          createdAt: true,
          user: {
            select: {
              id: true,
              email: true,
              name: true,
              createdAt: true,
              lastSeenAt: true,
              bannedAt: true,
              bannedReason: true,
              // Their active workspace: their account-wide role mirrors that one.
              workspaceId: true,
              _count: { select: { posts: true, memberships: true } },
            },
          },
        },
      },
      clients: {
        orderBy: { name: "asc" },
        select: {
          id: true,
          name: true,
          color: true,
          createdAt: true,
          _count: { select: { posts: true } },
          accounts: { select: accountSelect },
        },
      },
      apiKeys: {
        orderBy: [{ revokedAt: { sort: "asc", nulls: "first" } }, { createdAt: "desc" }],
        select: apiKeySelect,
      },
      storage: { select: storageSelect },
    },
  });
  if (!ws) notFound();

  const accountIds = ws.clients.flatMap((c) => c.accounts.map((a) => a.id));
  const since = new Date(Date.now() - TIMELINE_DAYS * DAY);
  const [usage, recentPosts, auditLog, notes, lastOutcomes, published, failed] = await Promise.all([
    getWorkspaceUsage(id),
    prisma.post.findMany({
      where: { client: { workspaceId: id } },
      orderBy: { createdAt: "desc" },
      take: 15,
      select: {
        id: true,
        body: true,
        title: true,
        status: true,
        approval: true,
        scheduledAt: true,
        createdAt: true,
        client: { select: { name: true, color: true } },
        targets: {
          select: { id: true, platform: true, status: true, error: true, attempts: true, permalink: true },
        },
      },
    }),
    prisma.adminAuditLog.findMany({
      where: { workspaceId: id, action: { not: "workspace.note" } },
      orderBy: { createdAt: "desc" },
      take: TIMELINE_MAX,
    }),
    // Notes are audit entries too: append-only, with author and time.
    prisma.adminAuditLog.findMany({
      where: { workspaceId: id, action: "workspace.note" },
      orderBy: { createdAt: "desc" },
      take: 50,
      select: { id: true, actorEmail: true, details: true, createdAt: true },
    }),
    lastOutcomeByAccount(accountIds),
    // Publishing, one line per day and platform rather than per post.
    prisma.$queryRaw<DayCount[]>`
      SELECT to_char(date_trunc('day', t."publishedAt"), 'YYYY-MM-DD') AS day, t.platform::text AS platform,
             COUNT(*)::int AS n, MAX(t."publishedAt") AS at
      FROM "PostTarget" t JOIN "Post" p ON p.id = t."postId" JOIN "Client" c ON c.id = p."clientId"
      WHERE c."workspaceId" = ${id} AND t.status = 'PUBLISHED' AND t."publishedAt" >= ${since}
      GROUP BY 1, 2`,
    prisma.$queryRaw<DayCount[]>`
      SELECT to_char(date_trunc('day', p."scheduledAt"), 'YYYY-MM-DD') AS day, t.platform::text AS platform,
             COUNT(*)::int AS n, MAX(p."scheduledAt") AS at
      FROM "PostTarget" t JOIN "Post" p ON p.id = t."postId" JOIN "Client" c ON c.id = p."clientId"
      WHERE c."workspaceId" = ${id} AND t.status = 'FAILED' AND p."scheduledAt" >= ${since} AND p."scheduledAt" <= ${new Date()}
      GROUP BY 1, 2`,
  ]);

  const { memberships, ...rest } = ws;
  const timeline = buildTimeline({
    ws,
    members: memberships,
    auditLog,
    published,
    failed,
  });
  return {
    ...rest,
    // Everyone with a membership here, with their role in this workspace.
    users: memberships.map((m) => ({ ...m.user, role: m.role })),
    lastSeenAt: memberships.reduce<Date | null>(
      (latest, m) => (m.user.lastSeenAt && (!latest || m.user.lastSeenAt > latest) ? m.user.lastSeenAt : latest),
      null,
    ),
    notes: notes.map((n) => ({
      id: n.id,
      author: n.actorEmail,
      createdAt: n.createdAt,
      text: (n.details as { note?: string } | null)?.note ?? "",
    })),
    clients: ws.clients.map((c) => ({
      ...c,
      accounts: c.accounts.map((a) => withHealth(a, lastOutcomes.get(a.id))),
    })),
    usage,
    recentPosts,
    timeline,
  };
}

/** How far back the workspace timeline reads publishing, and how long it gets. */
const TIMELINE_DAYS = 30;
const TIMELINE_MAX = 60;

type DayCount = { day: string; platform: string; n: number; at: Date };

export type TimelineKind = "admin" | "workspace" | "member" | "client" | "account" | "key" | "published" | "failed";
export interface TimelineEvent {
  id: string;
  at: Date;
  kind: TimelineKind;
  title: string;
  detail?: string | null;
  /** Who did it, when known (an admin's or member's email). */
  by?: string | null;
  /** For admin entries: the full audit row, shown with AuditLine's wording. */
  audit?: { action: string; details: Prisma.JsonValue | null; reason: string | null };
}

const PLATFORM_NAME: Record<string, string> = { LINKEDIN: "LinkedIn", INSTAGRAM: "Instagram", YOUTUBE: "YouTube" };

/**
 * One feed of what happened in a workspace, newest first: admin actions, and
 * the workspace's own milestones (people joining, clients and accounts added,
 * API keys made or revoked, daily publishing and failures). Like the activity
 * tab of a CRM, it answers "what's been going on here?" in one place.
 */
function buildTimeline(input: {
  ws: {
    id: string;
    createdAt: Date;
    clients: { id: string; name: string; createdAt: Date; accounts: { id: string; platform: Platform; displayName: string; createdAt: Date }[] }[];
    apiKeys: { id: string; name: string; prefix: string; createdAt: Date; revokedAt: Date | null; user: { email: string } }[];
  };
  members: { role: string; createdAt: Date; user: { id: string; email: string } }[];
  auditLog: { id: string; action: string; details: Prisma.JsonValue | null; reason: string | null; actorEmail: string; createdAt: Date }[];
  published: DayCount[];
  failed: DayCount[];
}): TimelineEvent[] {
  const { ws } = input;
  const events: TimelineEvent[] = [
    { id: `ws-${ws.id}`, at: ws.createdAt, kind: "workspace", title: "Workspace created" },
  ];
  for (const m of input.members) {
    events.push({
      id: `member-${m.user.id}`,
      at: m.createdAt,
      kind: "member",
      title: `${m.user.email} joined`,
      detail: m.role === "ADMIN" ? "As an admin" : "As a manager",
    });
  }
  for (const c of ws.clients) {
    events.push({ id: `client-${c.id}`, at: c.createdAt, kind: "client", title: `Added client ${c.name}` });
    for (const a of c.accounts) {
      events.push({
        id: `account-${a.id}`,
        at: a.createdAt,
        kind: "account",
        title: `Connected ${PLATFORM_NAME[a.platform] ?? a.platform} account ${a.displayName}`,
        detail: `For ${c.name}`,
      });
    }
  }
  for (const k of ws.apiKeys) {
    events.push({ id: `key-${k.id}`, at: k.createdAt, kind: "key", title: `Created API key "${k.name}"`, detail: `${k.prefix}…`, by: k.user.email });
    if (k.revokedAt) {
      events.push({ id: `key-revoked-${k.id}`, at: k.revokedAt, kind: "key", title: `Revoked API key "${k.name}"`, detail: `${k.prefix}…` });
    }
  }
  const byDay = (rows: DayCount[], kind: "published" | "failed") => {
    const days = new Map<string, DayCount[]>();
    for (const r of rows) days.set(r.day, [...(days.get(r.day) ?? []), r]);
    for (const [day, list] of days) {
      const n = list.reduce((sum, r) => sum + r.n, 0);
      events.push({
        id: `${kind}-${day}`,
        at: new Date(Math.max(...list.map((r) => new Date(r.at).getTime()))),
        kind,
        title: kind === "published" ? `Published ${n} post${n === 1 ? "" : "s"}` : `${n} post${n === 1 ? "" : "s"} failed`,
        detail: list
          .sort((a, b) => b.n - a.n)
          .map((r) => `${PLATFORM_NAME[r.platform] ?? r.platform} ${r.n}`)
          .join(" · "),
      });
    }
  };
  byDay(input.published, "published");
  byDay(input.failed, "failed");
  for (const a of input.auditLog) {
    events.push({
      id: `audit-${a.id}`,
      at: a.createdAt,
      kind: "admin",
      title: a.action,
      by: a.actorEmail,
      audit: { action: a.action, details: a.details, reason: a.reason },
    });
  }
  return events.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, TIMELINE_MAX);
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

export async function listUsers(opts: { q?: string; status?: "banned"; page?: number; all?: boolean }) {
  await requirePlatformAdmin();
  const q = opts.q?.trim();
  const base: Prisma.UserWhereInput = q
    ? {
        OR: [
          { email: { contains: q.toLowerCase() } },
          { name: { contains: q, mode: "insensitive" } },
          { id: q },
        ],
      }
    : {};
  const where: Prisma.UserWhereInput = {
    ...base,
    ...(opts.status === "banned" && { bannedAt: { not: null } }),
  };
  const { skip, take, page } = opts.all ? { skip: 0, take: 10000, page: 1 } : pageOf(opts.page);
  const [total, rows, all, banned] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip,
      take,
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        createdAt: true,
        lastSeenAt: true,
        bannedAt: true,
        youtubeRuleExempt: true,
        bannedReason: true,
        workspace: { select: { id: true, name: true, plan: true, suspendedAt: true, earlyFeatures: true } },
        _count: { select: { posts: true, memberships: true } },
      },
    }),
    prisma.user.count({ where: base }),
    prisma.user.count({ where: { ...base, bannedAt: { not: null } } }),
  ]);
  return { total, page, rows, counts: { all, banned } };
}

// ---------------------------------------------------------------------------
// Connected accounts
// ---------------------------------------------------------------------------

const accountSelect = {
  id: true,
  platform: true,
  displayName: true,
  tokenExpires: true,
  createdAt: true,
  // Only whether one exists. The token itself never leaves the server.
  refreshToken: true,
} satisfies Prisma.SocialAccountSelect;

export type AccountHealth = "ok" | "renews" | "expiring" | "expired" | "reconnect" | "unknown";

const AUTH_ERROR = /reconnect|revoked|expired|invalid_grant|unauthori[sz]ed|\b401\b|access token|session/i;

async function lastOutcomeByAccount(ids: string[]) {
  const map = new Map<string, { status: TargetStatus; error: string | null; at: Date | null }>();
  if (!ids.length) return map;
  const rows = await prisma.$queryRaw<
    { accountId: string; status: TargetStatus; error: string | null; at: Date | null }[]
  >`
    SELECT DISTINCT ON (t."accountId") t."accountId", t.status, t.error,
      COALESCE(t."publishedAt", p."scheduledAt") AS at
    FROM "PostTarget" t JOIN "Post" p ON p.id = t."postId"
    WHERE t.status IN ('PUBLISHED', 'FAILED') AND t."accountId" = ANY(${ids})
    ORDER BY t."accountId", COALESCE(t."publishedAt", p."scheduledAt") DESC NULLS LAST`;
  for (const r of rows) map.set(r.accountId, r);
  return map;
}

function withHealth(
  a: Prisma.SocialAccountGetPayload<{ select: typeof accountSelect }>,
  last: { status: TargetStatus; error: string | null; at: Date | null } | undefined,
) {
  const { refreshToken, ...rest } = a;
  const now = Date.now();
  const expires = a.tokenExpires?.getTime() ?? null;
  // YouTube's access token lives an hour by design; the refresh token is what
  // matters, so expiry alone says nothing there.
  const refreshes = !!refreshToken;
  let health: AccountHealth;
  if (last?.status === "FAILED" && last.error && AUTH_ERROR.test(last.error)) health = "reconnect";
  else if (a.platform === "YOUTUBE" && refreshes) health = "renews";
  else if (expires === null) health = "unknown";
  else if (expires < now) health = "expired";
  else if (expires < now + 7 * DAY) health = refreshes ? "renews" : "expiring";
  else health = "ok";
  return {
    ...rest,
    refreshes,
    health,
    lastStatus: last?.status ?? null,
    lastError: last?.status === "FAILED" ? last.error : null,
    lastAt: last?.at ?? null,
  };
}

export const needsAttention = (h: AccountHealth) => h === "reconnect" || h === "expired" || h === "expiring";

/** Every account (up to 500) with its health. Callers check for an admin. */
async function loadAccounts(q?: string) {
  const accounts = await prisma.socialAccount.findMany({
    where: q
      ? {
          OR: [
            { displayName: { contains: q, mode: "insensitive" } },
            { client: { name: { contains: q, mode: "insensitive" } } },
            { client: { workspace: { name: { contains: q, mode: "insensitive" } } } },
          ],
        }
      : undefined,
    orderBy: { createdAt: "desc" },
    take: 500,
    select: {
      ...accountSelect,
      client: {
        select: { id: true, name: true, color: true, workspace: { select: { id: true, name: true } } },
      },
    },
  });
  const outcomes = await lastOutcomeByAccount(accounts.map((a) => a.id));
  return accounts.map((a) => {
    const { client, ...acct } = a;
    return { ...withHealth(acct, outcomes.get(a.id)), client };
  });
}

export async function listAccounts(opts: { filter?: "attention"; q?: string }) {
  await requirePlatformAdmin();
  const rows = await loadAccounts(opts.q?.trim());
  return {
    rows: opts.filter === "attention" ? rows.filter((r) => needsAttention(r.health)) : rows,
    attention: rows.filter((r) => needsAttention(r.health)).length,
    total: rows.length,
  };
}

// ---------------------------------------------------------------------------
// Posts and publishing
// ---------------------------------------------------------------------------

function overdueWhere(now: Date, publishable: boolean): Prisma.PostTargetWhereInput {
  return {
    status: "SCHEDULED",
    post: {
      scheduledAt: { lt: new Date(now.getTime() - OVERDUE_AFTER_MS) },
      status: { in: ["SCHEDULED", "PUBLISHING"] },
      // "publishable": what the publisher should have taken by now. Without
      // it, also the posts held back on purpose (approval, suspension).
      ...(publishable && {
        approval: "APPROVED",
        client: { workspace: { suspendedAt: null } },
      }),
    },
    ...(publishable && { attempts: { lt: MAX_ATTEMPTS } }),
  };
}

/** Claimed over 10 minutes ago; a publisher run is cut off after 5. */
function stuckWhere(now: Date): Prisma.PostTargetWhereInput {
  return staleProcessingWhere(now, STUCK_AFTER_MS);
}

const targetRowSelect = {
  id: true,
  platform: true,
  status: true,
  error: true,
  attempts: true,
  publishedAt: true,
  permalink: true,
  account: { select: { displayName: true } },
  post: {
    select: {
      id: true,
      body: true,
      title: true,
      status: true,
      approval: true,
      scheduledAt: true,
      updatedAt: true,
      client: {
        select: {
          id: true,
          name: true,
          color: true,
          workspace: { select: { id: true, name: true, suspendedAt: true } },
        },
      },
    },
  },
} satisfies Prisma.PostTargetSelect;

export type PostsTab = "failed" | "stuck" | "overdue" | "upcoming";

export async function listTargets(tab: PostsTab, page?: number) {
  await requirePlatformAdmin();
  const now = new Date();
  const where: Prisma.PostTargetWhereInput =
    tab === "failed"
      ? { status: "FAILED" }
      : tab === "stuck"
        ? stuckWhere(now)
        : tab === "overdue"
          ? overdueWhere(now, false)
          : {
              status: "SCHEDULED",
              post: {
                scheduledAt: { gte: now, lte: new Date(now.getTime() + DAY) },
                status: { in: ["SCHEDULED", "PUBLISHING"] },
              },
            };
  const orderBy: Prisma.PostTargetOrderByWithRelationInput =
    tab === "failed" ? { post: { updatedAt: "desc" } } : { post: { scheduledAt: "asc" } };
  const { skip, take, page: p } = pageOf(page);
  const [total, rows, settings, counts] = await Promise.all([
    prisma.postTarget.count({ where }),
    prisma.postTarget.findMany({ where, orderBy, skip, take, select: targetRowSelect }),
    getPlatformSettings(),
    Promise.all([
      prisma.postTarget.count({ where: { status: "FAILED" } }),
      prisma.postTarget.count({ where: stuckWhere(now) }),
      prisma.postTarget.count({ where: overdueWhere(now, false) }),
      prisma.postTarget.count({
        where: {
          status: "SCHEDULED",
          post: {
            scheduledAt: { gte: now, lte: new Date(now.getTime() + DAY) },
            status: { in: ["SCHEDULED", "PUBLISHING"] },
          },
        },
      }),
    ]),
  ]);

  return {
    total,
    page: p,
    counts: { failed: counts[0], stuck: counts[1], overdue: counts[2], upcoming: counts[3] },
    rows: rows.map((r) => ({
      ...r,
      // Why an overdue post hasn't gone out, in the order the publisher checks.
      heldBecause:
        tab !== "overdue"
          ? null
          : settings.publishingPaused
            ? "Publishing is paused"
            : r.post.client.workspace.suspendedAt
              ? "Workspace suspended"
              : r.post.approval !== "APPROVED"
                ? "Waiting for approval"
                : r.attempts >= MAX_ATTEMPTS
                  ? "Out of attempts"
                  : "Publisher hasn't picked it up",
    })),
  };
}

// ---------------------------------------------------------------------------
// API keys, storage, audit, platform
// ---------------------------------------------------------------------------

const apiKeySelect = {
  id: true,
  name: true,
  prefix: true,
  lastUsedAt: true,
  useCount: true,
  revokedAt: true,
  createdAt: true,
  user: { select: { email: true } },
} satisfies Prisma.ApiKeySelect;

export async function listApiKeys(opts: { q?: string; status?: "active" | "revoked"; page?: number }) {
  await requirePlatformAdmin();
  const q = opts.q?.trim();
  const where: Prisma.ApiKeyWhereInput = {
    ...(q && {
      OR: [
        { name: { contains: q, mode: "insensitive" } },
        { prefix: { startsWith: q } },
        { workspace: { name: { contains: q, mode: "insensitive" } } },
        { user: { email: { contains: q.toLowerCase() } } },
      ],
    }),
    ...(opts.status === "active" && { revokedAt: null }),
    ...(opts.status === "revoked" && { revokedAt: { not: null } }),
  };
  const { skip, take, page } = pageOf(opts.page);
  const [total, rows] = await Promise.all([
    prisma.apiKey.count({ where }),
    prisma.apiKey.findMany({
      where,
      orderBy: [{ revokedAt: { sort: "asc", nulls: "first" } }, { lastUsedAt: { sort: "desc", nulls: "last" } }],
      skip,
      take,
      select: { ...apiKeySelect, workspace: { select: { id: true, name: true } } },
    }),
  ]);
  return { total, page, rows };
}

const storageSelect = {
  provider: true,
  bucket: true,
  endpoint: true,
  region: true,
  jurisdiction: true,
  publicUrl: true,
  verifiedAt: true,
  updatedAt: true,
} satisfies Prisma.StorageConfigSelect;

export async function listStorageConfigs() {
  await requirePlatformAdmin();
  return prisma.storageConfig.findMany({
    orderBy: { updatedAt: "desc" },
    select: {
      ...storageSelect,
      workspace: { select: { id: true, name: true, disabledFeatures: true } },
    },
  });
}

export async function listAudit(opts: {
  q?: string;
  group?: AuditGroup;
  actor?: string;
  page?: number;
  all?: boolean;
}) {
  await requirePlatformAdmin();
  const q = opts.q?.trim();
  const group = AUDIT_GROUPS.find((g) => g.key === opts.group);
  const where: Prisma.AdminAuditLogWhereInput = {
    AND: [
      q
        ? {
            OR: [
              { action: { contains: q } },
              { actorEmail: { contains: q.toLowerCase() } },
              { workspaceId: q },
              { targetId: q },
              { reason: { contains: q, mode: "insensitive" } },
              // Names and emails kept in the details (a deleted workspace's name, a banned email).
              { details: { path: ["name"], string_contains: q } },
              { details: { path: ["email"], string_contains: q.toLowerCase() } },
            ],
          }
        : {},
      group ? { OR: group.prefixes.map((p) => ({ action: { startsWith: p } })) } : {},
      opts.actor ? { actorEmail: opts.actor } : {},
    ],
  };
  const { skip, take, page } = opts.all ? { skip: 0, take: 10000, page: 1 } : pageOf(opts.page);
  const [total, rows, actors] = await Promise.all([
    prisma.adminAuditLog.count({ where }),
    prisma.adminAuditLog.findMany({ where, orderBy: { createdAt: "desc" }, skip, take }),
    prisma.adminAuditLog.groupBy({ by: ["actorEmail"], _count: { _all: true }, orderBy: { actorEmail: "asc" } }),
  ]);
  return {
    total,
    page,
    actors: actors.map((a) => ({ email: a.actorEmail, count: a._count._all })),
    rows: await withWorkspaceNames(rows),
  };
}

/** Files posts still use in one of Cue's stores (shared files counted once). */
async function storeUsage(store: CueStore) {
  const patterns = storeBases(store).map((b) => `${b}/%`);
  const [row] = await prisma.$queryRaw<{ files: bigint; bytes: bigint }[]>`
    SELECT COUNT(*)::bigint AS files, COALESCE(SUM(size), 0)::bigint AS bytes
    FROM (
      SELECT max(m."sizeBytes") AS size FROM "MediaAsset" m
      WHERE m.url LIKE ANY(${patterns}) AND m."removedAt" IS NULL
      GROUP BY m."storageKey"
    ) f`;
  return { files: Number(row?.files ?? 0), bytes: Number(row?.bytes ?? 0) };
}

/** Where uploads go right now, how full the disk and R2 are, and what each store holds. */
async function mediaStorageOverview() {
  const [disk, r2, onDisk, onR2] = await Promise.all([diskStatus(), r2Usage(), storeUsage("disk"), storeUsage("r2")]);
  return { disk, r2, onDisk, onR2 };
}

export async function getPlatformPage() {
  await requirePlatformAdmin();
  const [settings, heartbeat, automationsHeartbeat, retentionHeartbeat, retentionFailing, mediaStorage] = await Promise.all([
    getPlatformSettings(),
    prisma.cronHeartbeat.findUnique({ where: { name: "publish" } }),
    // Instagram comment automations' job, every 5 minutes (runs once launched or unlocked early).
    prisma.cronHeartbeat.findUnique({ where: { name: "automations" } }),
    // Video retention, hourly (src/lib/media-retention.ts).
    prisma.cronHeartbeat.findUnique({ where: { name: "media-retention" } }),
    prisma.mediaAsset.count({ where: { removedAt: null, removalError: { not: null } } }),
    mediaStorageOverview(),
  ]);
  return {
    settings,
    heartbeat,
    automationsHeartbeat,
    retentionHeartbeat,
    retentionFailing,
    mediaStorage,
    admins: platformAdminEmails(),
  };
}

export async function getThemesPage() {
  await requirePlatformAdmin();
  const [settings, lastChange] = await Promise.all([
    getPlatformSettings(),
    prisma.adminAuditLog.findFirst({ where: { action: "platform.theme" }, orderBy: { createdAt: "desc" } }),
  ]);
  return { current: settings.siteTheme, lastChange };
}

export async function getPricingPage() {
  await requirePlatformAdmin();
  const [prices, rows, lastChange, refs] = await Promise.all([
    getPlanPricesFresh(),
    prisma.planPrice.findMany(),
    prisma.adminAuditLog.findFirst({ where: { action: "platform.pricing" }, orderBy: { createdAt: "desc" } }),
    prisma.razorpayPlanRef.findMany({ orderBy: [{ plan: "asc" }, { period: "asc" }, { amountPaise: "asc" }] }),
  ]);
  return { prices, rows, lastChange, refs, paymentsOn: paymentsConfigured() };
}
