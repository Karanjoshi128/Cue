import type { Prisma } from "@prisma/client";
import { needsApproval } from "@/lib/calendar-shared";
import { prisma } from "@/lib/prisma";
import { reviewSelect } from "@/lib/approvals";
import { POST_FILTERS, PUBLISHED_MAX, PUBLISHED_PAGE, searchText, type PostFilter } from "@/lib/post-filters";

/** What a card shows, and what reviewOf needs. Never whole accounts: their rows hold the tokens. */
const cardSelect = {
  ...reviewSelect,
  id: true,
  status: true,
  approval: true,
  createdVia: true,
  scheduledAt: true,
  client: { select: { name: true, color: true } },
  targets: {
    ...reviewSelect.targets,
    select: {
      ...reviewSelect.targets.select,
      id: true,
      status: true,
      error: true,
      permalink: true,
      enhancementError: true,
      enhancedAt: true,
    },
  },
  comments: {
    orderBy: { createdAt: "asc" },
    select: { id: true, body: true, authorId: true, createdAt: true, author: { select: { name: true, email: true } } },
  },
} satisfies Prisma.PostSelect;

/**
 * The Queue's posts: all that aren't published, and the latest published ones,
 * the only kind that keeps piling up. With a search, also the older published
 * posts it finds. Two kinds of published post are always there, see `kept`.
 */
export async function loadQueue(
  workspaceId: string,
  opts: { clientId?: string; published?: number; search?: string } = {},
) {
  const limit = Math.min(Math.max(Math.trunc(opts.published ?? 0) || 0, PUBLISHED_PAGE), PUBLISHED_MAX);
  const search = searchText(opts.search ?? "");
  const scope = { client: { workspaceId }, clientId: opts.clientId } satisfies Prisma.PostWhereInput;
  // To the database, % and _ stand for any text.
  const contains = { contains: search.replace(/[\\%_]/g, "\\$&"), mode: "insensitive" } as const;
  const dayAgo = new Date(Date.now() - 86_400_000);
  const kept = {
    status: "PUBLISHED",
    OR: [
      // Went out in the last day, though planned for earlier: approved late, for example.
      // `not: null`, or one without a time would be neither kept nor NOT kept.
      { scheduledAt: { not: null, lt: dayAgo }, targets: { some: { publishedAt: { gte: dayAgo } } } },
      // Its thumbnail isn't on YouTube yet, and only its card has the button to try again.
      { media: { some: { role: "COVER" } }, targets: { some: { platform: "YOUTUBE", enhancedAt: null } } },
    ],
  } satisfies Prisma.PostWhereInput;
  const published = { ...scope, status: "PUBLISHED", NOT: kept } satisfies Prisma.PostWhereInput;
  const matching = {
    ...published,
    // An empty OR finds nothing.
    OR: search ? [{ body: contains }, { client: { name: contains } }] : [],
  } satisfies Prisma.PostWhereInput;
  const latestFirst = {
    orderBy: [{ scheduledAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    take: limit,
    select: cardSelect,
  } satisfies Prisma.PostFindManyArgs;

  const byStatus = prisma.post.groupBy({ by: ["status", "approval"], where: scope, _count: true });

  // All from one moment, or a post that goes out meanwhile could be in two of these lists, or in none.
  const [open, latest, found, matches, groups] = await prisma.$transaction(
    [
      prisma.post.findMany({
        where: { ...scope, OR: [{ status: { not: "PUBLISHED" } }, kept] },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: cardSelect,
      }),
      prisma.post.findMany({ where: published, ...latestFirst }),
      prisma.post.findMany({ where: matching, ...latestFirst }),
      prisma.post.count({ where: matching }),
      byStatus,
    ],
    { isolationLevel: "RepeatableRead" },
  );

  const loaded = new Set(latest.map((p) => p.id));
  const counts = Object.fromEntries(POST_FILTERS.map((f) => [f, 0])) as Record<PostFilter, number>;
  let awaiting = 0;
  for (const { status, approval, _count } of groups) {
    counts.ALL += _count;
    counts[status] += _count;
    if (needsApproval({ status, approval })) awaiting += _count;
  }
  return {
    posts: [...open, ...latest, ...found.filter((p) => !loaded.has(p.id))],
    counts,
    awaiting,
    published: limit,
    search,
    moreMatches: matches - found.length,
  };
}
