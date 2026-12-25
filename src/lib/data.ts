import { cache } from "react";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type {
  CalendarFilters,
  CalendarPost,
  PostKind,
  StatusFilter,
} from "@/lib/calendar-shared";
import { requireAdmin, requireUser, requireWorkspaceId } from "@/lib/auth";

// Every function here self-scopes to the caller's workspace via
// requireWorkspaceId(), so a page can never accidentally read another tenant's
// data. Posts / accounts are reached through their Client's workspaceId.

export const getWorkspace = cache(async () => {
  const workspaceId = await requireWorkspaceId();
  return prisma.workspace.findUnique({ where: { id: workspaceId } });
});

/**
 * API keys for Settings (admins only). Selects explicitly so the hash never
 * leaves the database - the display prefix is all the UI needs.
 */
export async function getApiKeys() {
  const admin = await requireAdmin();
  return prisma.apiKey.findMany({
    where: { workspaceId: admin.workspaceId },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      name: true,
      prefix: true,
      lastUsedAt: true,
      revokedAt: true,
      createdAt: true,
      user: { select: { name: true, email: true } },
    },
  });
}

/**
 * The workspace's own media bucket, if one is connected, for Settings. The
 * secret never leaves the server; members who aren't admins also don't see
 * the full access key ID.
 */
export async function getStorageSummary() {
  const user = await requireUser();
  const cfg = await prisma.storageConfig.findUnique({
    where: { workspaceId: user.workspaceId },
    select: {
      provider: true,
      accountId: true,
      jurisdiction: true,
      endpoint: true,
      region: true,
      bucket: true,
      forcePathStyle: true,
      accessKeyId: true,
      publicUrl: true,
      verifiedAt: true,
      updatedAt: true,
    },
  });
  if (!cfg) return null;
  const isAdmin = user.role === "ADMIN";
  return {
    ...cfg,
    accountId: isAdmin ? cfg.accountId : null,
    accessKeyId: isAdmin ? cfg.accessKeyId : `…${cfg.accessKeyId.slice(-4)}`,
    verifiedAt: cfg.verifiedAt?.toISOString() ?? null,
    updatedAt: cfg.updatedAt.toISOString(),
  };
}

export type StorageSummary = NonNullable<
  Awaited<ReturnType<typeof getStorageSummary>>
>;

/** The workspace's members (with their role here) and its open invites. */
export async function getTeam() {
  const workspaceId = await requireWorkspaceId();
  const [memberships, invites] = await Promise.all([
    prisma.membership.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "asc" },
      select: {
        role: true,
        user: { select: { id: true, name: true, email: true, lastSeenAt: true } },
      },
    }),
    prisma.invite.findMany({
      where: { workspaceId, acceptedAt: null, declinedAt: null, revokedAt: null },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        email: true,
        role: true,
        expiresAt: true,
        lastSentAt: true,
        invitedBy: { select: { name: true, email: true } },
      },
    }),
  ]);
  return {
    members: memberships.map((m) => ({ ...m.user, role: m.role })),
    invites,
  };
}

export async function getClients() {
  const workspaceId = await requireWorkspaceId();
  return prisma.client.findMany({
    where: { workspaceId },
    orderBy: { name: "asc" },
    include: {
      accounts: true,
      _count: { select: { posts: true } },
    },
  });
}

/**
 * Minimal client list for the topbar switcher, which renders on every page.
 * Deliberately not getClients(): that pulls each client's social accounts
 * (including their encrypted tokens) and post counts, none of which the
 * switcher uses.
 */
export async function getClientOptions() {
  const workspaceId = await requireWorkspaceId();
  return prisma.client.findMany({
    where: { workspaceId },
    select: { id: true, name: true, color: true },
    orderBy: { name: "asc" },
  });
}

export async function getClient(id: string) {
  const workspaceId = await requireWorkspaceId();
  return prisma.client.findFirst({
    where: { id, workspaceId },
    include: { accounts: true },
  });
}

export async function getPosts(filter?: {
  clientId?: string;
  status?: string;
}) {
  const workspaceId = await requireWorkspaceId();
  return prisma.post.findMany({
    where: {
      client: { workspaceId },
      ...(filter?.clientId ? { clientId: filter.clientId } : {}),
      ...(filter?.status ? { status: filter.status as never } : {}),
    },
    // Queue shows newest first - the most recently created posts on top.
    orderBy: { createdAt: "desc" },
    include: {
      client: true,
      // Media and accounts in the order the approval fingerprint uses (reviewOf).
      media: { orderBy: { sortOrder: "asc" } },
      targets: { orderBy: { accountId: "asc" }, include: { account: true } },
      comments: {
        include: { author: true },
        orderBy: { createdAt: "asc" },
      },
    },
  });
}

export async function getPost(id: string) {
  const workspaceId = await requireWorkspaceId();
  return prisma.post.findFirst({
    where: { id, client: { workspaceId } },
    include: {
      client: true,
      media: { orderBy: { sortOrder: "asc" } },
      targets: { include: { account: true } },
    },
  });
}

export async function getDashboardStats(clientId?: string) {
  const workspaceId = await requireWorkspaceId();
  const now = new Date();
  const soon = new Date(Date.now() + 7 * 86_400_000);
  // The dashboard's two-week strip. Starts a day back so "today" is always
  // fully covered whatever the viewer's time zone.
  const horizonFrom = new Date(Date.now() - 86_400_000);
  const horizonTo = new Date(Date.now() + 15 * 86_400_000);

  // Post scope: always the workspace, optionally narrowed to one client.
  const postScope = {
    client: { workspaceId },
    ...(clientId ? { clientId } : {}),
  };

  const [
    clients,
    scheduled,
    published,
    failed,
    expiring,
    drafts,
    pending,
    upcoming,
    clientRows,
    grouped,
    horizon,
    accounts,
  ] = await Promise.all([
    clientId ? 1 : prisma.client.count({ where: { workspaceId } }),
    prisma.post.count({ where: { status: "SCHEDULED", ...postScope } }),
    prisma.postHistory.count({
      where: { workspaceId, ...(clientId ? { clientId } : {}) },
    }),
    prisma.postTarget.count({
      where: { status: "FAILED", post: postScope },
    }),
    prisma.socialAccount.count({
      where: {
        client: { workspaceId },
        ...(clientId ? { clientId } : {}),
        // YouTube's hour-long access tokens are renewed at publish time, so for
        // it only a dropped refresh token (dead connection) counts.
        OR: [
          {
            platform: { not: "YOUTUBE" },
            tokenExpires: { not: null, lte: soon },
          },
          { platform: "YOUTUBE", refreshToken: null },
        ],
      },
    }),
    prisma.post.count({ where: { status: "DRAFT", ...postScope } }),
    prisma.post.count({
      where: {
        approval: { in: ["PENDING", "CHANGES_REQUESTED"] },
        ...postScope,
      },
    }),
    prisma.post.findMany({
      where: { status: "SCHEDULED", scheduledAt: { gte: now }, ...postScope },
      orderBy: { scheduledAt: "asc" },
      take: 6,
      include: { client: true, targets: true },
    }),
    prisma.client.findMany({
      where: { workspaceId, ...(clientId ? { id: clientId } : {}) },
      select: { id: true, name: true, color: true },
      orderBy: { name: "asc" },
      take: 6,
    }),
    prisma.post.groupBy({
      by: ["clientId"],
      where: { status: "SCHEDULED", ...postScope },
      _count: { _all: true },
    }),
    prisma.post.findMany({
      where: {
        status: { in: ["SCHEDULED", "PUBLISHED", "PARTIAL", "FAILED"] },
        scheduledAt: { gte: horizonFrom, lt: horizonTo },
        ...postScope,
      },
      orderBy: { scheduledAt: "asc" },
      select: {
        id: true,
        status: true,
        scheduledAt: true,
        client: { select: { name: true, color: true } },
      },
    }),
    prisma.socialAccount.count({
      where: {
        client: { workspaceId },
        ...(clientId ? { clientId } : {}),
      },
    }),
  ]);

  const countByClient = new Map(grouped.map((g) => [g.clientId, g._count._all]));
  const clientList = clientRows.map((c) => ({
    ...c,
    scheduled: countByClient.get(c.id) ?? 0,
  }));

  return {
    clients,
    scheduled,
    published,
    failed,
    expiring,
    drafts,
    pending,
    upcoming,
    clientList,
    horizon,
    accounts,
  };
}

/**
 * The next scheduled post, for the "next cue" countdown in the app shell.
 * One indexed row, so it's cheap enough to run on every page.
 */
export async function getNextCue(clientId?: string) {
  const workspaceId = await requireWorkspaceId();
  return prisma.post.findFirst({
    where: {
      status: "SCHEDULED",
      scheduledAt: { gte: new Date() },
      client: { workspaceId },
      ...(clientId ? { clientId } : {}),
    },
    orderBy: { scheduledAt: "asc" },
    select: {
      id: true,
      body: true,
      title: true,
      scheduledAt: true,
      client: { select: { name: true, color: true } },
      targets: { select: { platform: true } },
    },
  });
}

const calendarPostSelect = {
  id: true,
  title: true,
  body: true,
  status: true,
  approval: true,
  scheduledAt: true,
  link: true,
  poll: true,
  client: { select: { id: true, name: true, color: true } },
  targets: {
    select: {
      id: true,
      platform: true,
      status: true,
      error: true,
      permalink: true,
      account: { select: { displayName: true } },
    },
  },
  media: {
    select: { type: true, url: true, title: true, removedAt: true },
    where: { role: "CONTENT" },
    orderBy: { sortOrder: "asc" },
  },
} satisfies Prisma.PostSelect;

type CalendarRow = Prisma.PostGetPayload<{ select: typeof calendarPostSelect }>;

/** The card glyph: what kind of post this is. */
function postKind(p: CalendarRow): PostKind {
  if (p.poll) return "poll";
  if (p.link) return "link";
  if (p.media.some((m) => m.type === "DOCUMENT")) return "document";
  if (p.media.some((m) => m.type === "VIDEO")) return "video";
  const images = p.media.filter((m) => m.type === "IMAGE").length;
  return images >= 2 ? "carousel" : images === 1 ? "image" : "text";
}

/** Plain, serialisable posts for the calendar board. */
function toCalendarPost(p: CalendarRow): CalendarPost {
  return {
    id: p.id,
    title: p.title,
    body: p.body,
    status: p.status,
    approval: p.approval,
    scheduledAt: p.scheduledAt?.toISOString() ?? null,
    kind: postKind(p),
    client: p.client,
    targets: p.targets.map((t) => ({
      id: t.id,
      platform: t.platform,
      status: t.status,
      account: t.account.displayName,
      error: t.error,
      permalink: t.permalink,
    })),
    media: p.media.map((m) => ({ ...m, removedAt: m.removedAt?.toISOString() ?? null })),
  };
}

/** Status chips to a Prisma condition: any one of them matches. */
function statusWhere(statuses: StatusFilter[]): Prisma.PostWhereInput {
  if (!statuses.length) return {};
  const or: Prisma.PostWhereInput[] = [];
  const s = new Set(statuses);
  if (s.has("SCHEDULED")) or.push({ status: { in: ["SCHEDULED", "PUBLISHING"] } });
  if (s.has("DRAFT")) or.push({ status: "DRAFT" });
  if (s.has("PUBLISHED")) or.push({ status: "PUBLISHED" });
  if (s.has("FAILED")) or.push({ status: { in: ["FAILED", "PARTIAL"] } });
  if (s.has("APPROVAL")) or.push({ approval: { in: ["PENDING", "CHANGES_REQUESTED"] } });
  return { OR: or };
}

/** Posts dated within [from, to], filtered by client, network and status. */
export async function getCalendarPosts(
  from: Date,
  to: Date,
  filters: CalendarFilters,
): Promise<CalendarPost[]> {
  const workspaceId = await requireWorkspaceId();
  const rows = await prisma.post.findMany({
    where: {
      client: { workspaceId },
      scheduledAt: { gte: from, lte: to },
      ...(filters.clients.length ? { clientId: { in: filters.clients } } : {}),
      ...(filters.platforms.length
        ? { targets: { some: { platform: { in: filters.platforms } } } }
        : {}),
      ...statusWhere(filters.statuses),
    },
    orderBy: { scheduledAt: "asc" },
    take: 2000,
    select: calendarPostSelect,
  });
  return rows.map(toCalendarPost);
}

/**
 * The calendar's "Unscheduled" drawer: drafts with no date, posts waiting on
 * approval, and anything that failed in the last 14 days. These are the posts
 * that need a person, and the dated ones may sit outside the visible range.
 */
export async function getUnscheduledPosts(clientIds: string[]): Promise<CalendarPost[]> {
  const workspaceId = await requireWorkspaceId();
  const since = new Date(Date.now() - 14 * 86_400_000);
  const rows = await prisma.post.findMany({
    where: {
      client: { workspaceId },
      ...(clientIds.length ? { clientId: { in: clientIds } } : {}),
      OR: [
        { status: "DRAFT", scheduledAt: null },
        {
          status: { in: ["DRAFT", "SCHEDULED"] },
          approval: { in: ["PENDING", "CHANGES_REQUESTED"] },
        },
        { status: { in: ["FAILED", "PARTIAL"] }, updatedAt: { gte: since } },
      ],
    },
    orderBy: { updatedAt: "desc" },
    take: 60,
    select: calendarPostSelect,
  });
  return rows.map(toCalendarPost);
}
