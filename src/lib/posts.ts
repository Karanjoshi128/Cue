import { z } from "zod";
import { hidesYoutubeData, mustApprove, type PostOrigin } from "@/lib/approvals";
import { Prisma, type Platform, type Post, type User } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { sendDuePost, sendDuePostAfterResponse } from "@/lib/publish";
import { ApiError } from "@/lib/api";
import { cleanYoutubeTags, youtubeTagsProblem } from "@/lib/youtube-tags";
import { limitProblem } from "@/lib/plans";
import { isPublishingPaused, PAUSED_MESSAGE } from "@/lib/platform-settings";
import { assertWorkspaceMedia, measureMedia, MEDIA_KEY, removeUnusedMediaAfterResponse } from "@/lib/media";
import { publishingOptionsSchema, publishingProblem, instagramUserTagSchema } from "@/lib/publishing-options";

// Post creation shared by the composer's server actions and POST /api/v1/posts.
//
// Deliberately NOT a "use server" module. Every export of a "use server" file
// becomes a Server Action that any browser can invoke, and createPostForUser()
// takes the acting user as an argument - exported from there, a caller could
// simply pass someone else's. Here, only server code can reach it, and each
// caller authenticates the user itself first.

/** YouTube's description limit - the only platform allowed past 3000. */
const YOUTUBE_BODY_MAX = 5000;
/** LinkedIn's post limit; the ceiling for any target that isn't YouTube. */
const DEFAULT_BODY_MAX = 3000;
/** Instagram's comment limit (YouTube allows more), so one cap fits both. */
const FIRST_COMMENT_MAX = 2200;

// LinkedIn-only content types.
const linkSchema = z.object({
  url: z.string().url().max(2048),
  title: z.string().max(200).optional(),
  description: z.string().max(300).optional(),
});
const pollSchema = z.object({
  question: z.string().min(1).max(140),
  options: z.array(z.string().min(1).max(30)).min(2).max(4),
  duration: z.enum(["ONE_DAY", "THREE_DAYS", "SEVEN_DAYS", "FOURTEEN_DAYS"]),
});

// Cleaned first (trimmed, empties dropped, duplicates removed) so the budget
// is measured on exactly what will be sent to YouTube.
const youtubeTagsSchema = z
  .array(z.string().max(500))
  .max(500)
  .optional()
  .transform((tags) => (tags ? cleanYoutubeTags(tags) : undefined))
  .superRefine((tags, ctx) => {
    const problem = tags ? youtubeTagsProblem(tags) : null;
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });

export const postSchema = z
  .object({
    clientId: z.string().min(1).max(100),
    // 5000 is YouTube's cap. Other platforms use their own limits in
    // assertPostIsPublishable(), once we know which accounts are targeted.
    body: z.string().min(1).max(YOUTUBE_BODY_MAX),
    // Commented under the post once it's live, on YouTube and Instagram
    // (LinkedIn ignores it). An empty string means none.
    firstComment: z
      .string()
      .trim()
      .max(FIRST_COMMENT_MAX)
      .optional()
      .transform((text) => text || undefined),
    // YouTube-only fields (ignored for other platforms).
    title: z.string().max(100).optional(),
    youtubePrivacy: z.enum(["public", "unlisted", "private"]).optional(),
    publishOptions: publishingOptionsSchema.optional(),
    youtubeTags: youtubeTagsSchema,
    youtubeCategoryId: z
      .string()
      .regex(/^\d{1,3}$/, 'youtubeCategoryId must be a YouTube category id, e.g. "24".')
      .optional(),
    accountIds: z.array(z.string().max(100)).min(1).max(50),
    // Offsets are accepted (e.g. +05:30), so callers needn't convert to UTC.
    scheduledAt: z.string().datetime({ offset: true }).nullable().optional(),
    // Items from presign, exactly as returned; assertWorkspaceMedia() checks
    // the url belongs to this workspace's storage. Up to 20 content
    // items plus one cover; per-platform preflight enforces the content limits.
    media: z
      .array(
        z.object({
          type: z.enum(["IMAGE", "VIDEO", "DOCUMENT"]),
          url: z.string().max(2048),
          storageKey: z
            .string()
            .regex(MEDIA_KEY, "storageKey must be the one returned by media/presign."),
          title: z.string().max(255).optional(),
          role: z.enum(["CONTENT", "COVER"]).optional(),
          altText: z.string().trim().max(1000).optional(),
          userTags: z.array(instagramUserTagSchema).max(20).optional(),
          // From the presign response; feeds storage usage on the plan.
          sizeBytes: z.number().int().nonnegative().optional(),
        }),
      )
      .max(21)
      .optional(),
    link: linkSchema.nullable().optional(),
    poll: pollSchema.nullable().optional(),
    // Per-account caption overrides; anything not listed uses `body`.
    overrides: z
      .array(
        z.object({
          accountId: z.string().max(100),
          body: z.string().max(YOUTUBE_BODY_MAX),
        }),
      )
      .max(50)
      .optional(),
    action: z.enum(["draft", "schedule", "now"]),
    // "approve": hold the post until someone approves it (in Cue or through
    // an approval link). YouTube posts made by the API or the connector are
    // always held, whatever this says.
    approvalMode: z.enum(["direct", "approve"]).optional(),
  })
  .refine((d) => d.action !== "schedule" || Boolean(d.scheduledAt), {
    message: "A scheduled post needs a date and time.",
    path: ["scheduledAt"],
  });

/** What callers send (before tags are cleaned). */
export type PostInput = z.input<typeof postSchema>;
/** What the schema produces once parsed. */
export type PostData = z.output<typeof postSchema>;

type TargetAccount = { id: string; platform: Platform; displayName: string; externalId?: string };

/**
 * Loads the requested accounts, scoped to the caller's workspace and the post's
 * client. Every requested id must resolve: quietly dropping one would let a
 * caller believe it published to an account it never reached.
 */
export async function resolveAccounts(
  user: User,
  data: PostData,
): Promise<TargetAccount[]> {
  const client = await prisma.client.findFirst({
    where: { id: data.clientId, workspaceId: user.workspaceId },
    select: { id: true },
  });
  // Same answer for "doesn't exist" and "another workspace's", so ids from
  // other tenants can't be probed.
  if (!client) throw new ApiError(404, "Client not found.");

  const wanted = [...new Set(data.accountIds)];
  const accounts = await prisma.socialAccount.findMany({
    where: {
      id: { in: wanted },
      clientId: data.clientId,
      client: { workspaceId: user.workspaceId },
    },
    select: { id: true, platform: true, displayName: true, externalId: true },
  });
  if (accounts.length === 0) {
    throw new ApiError(
      400,
      "Select at least one connected account for this client.",
    );
  }
  if (accounts.length !== wanted.length) {
    const found = new Set(accounts.map((a) => a.id));
    const missing = wanted.filter((id) => !found.has(id));
    throw new ApiError(
      400,
      `These accounts aren't connected to this client: ${missing.join(", ")}`,
    );
  }
  return accounts;
}

/**
 * Rules that depend on which platforms are targeted, so they can't live in
 * the schema. Enforced for the composer and the API alike.
 */
export function assertPostIsPublishable(
  accounts: TargetAccount[],
  data: PostData,
): void {
  const overrides = new Map(
    (data.overrides ?? []).map((o) => [o.accountId, o.body]),
  );
  for (const a of accounts) {
    const cap = a.platform === "YOUTUBE" ? YOUTUBE_BODY_MAX : a.platform === "INSTAGRAM" ? 2200 : DEFAULT_BODY_MAX;
    const text = overrides.get(a.id) ?? data.body;
    if (text.length > cap) {
      throw new ApiError(
        400,
        `${a.displayName}: caption is over the ${cap}-character limit.`,
      );
    }
  }

  // Drafts may be incomplete. They pass through here again when scheduled or
  // published, which is when these become hard requirements.
  if (data.action === "draft") return;
  for (const a of accounts) {
    const problem = publishingProblem(a.platform, data.media ?? [], data.publishOptions ?? {}, {
      link: data.link, poll: data.poll, firstComment: data.firstComment, externalId: a.externalId,
    });
    if (problem) throw new ApiError(400, `${a.displayName}: ${problem}`);
    if (a.platform === "YOUTUBE" && (/[<>]/.test(data.title ?? "") || /[<>]/.test(overrides.get(a.id) ?? data.body))) {
      throw new ApiError(400, `${a.displayName}: YouTube titles and descriptions cannot contain < or >.`);
    }
  }
  if (accounts.some((a) => a.platform === "YOUTUBE")) {
    if (!data.title?.trim()) {
      throw new ApiError(400, "A title is required when publishing to YouTube.");
    }
    if (!data.media?.some((m) => m.type === "VIDEO")) {
      throw new ApiError(400, "YouTube needs a video: add a VIDEO item to media.");
    }
  }
}

/** Builds the per-target rows, applying a caption override where one differs. */
export function buildTargets(accounts: TargetAccount[], data: PostData) {
  const overrides = new Map(
    (data.overrides ?? []).map((o) => [o.accountId, o.body.trim()]),
  );
  return accounts.map((a) => {
    const ov = overrides.get(a.id);
    return {
      accountId: a.id,
      platform: a.platform,
      status: "SCHEDULED" as const,
      bodyOverride: ov && ov !== data.body.trim() ? ov : null,
    };
  });
}

/**
 * The YouTube-only columns. Empty values are written as null / [] rather than
 * left untouched, so an edit that drops YouTube also drops its settings.
 */
export function youtubeColumns(data: PostData) {
  return {
    title: data.title ?? null,
    youtubePrivacy: data.youtubePrivacy ?? null,
    youtubeTags: data.youtubeTags ?? [],
    youtubeCategoryId: data.youtubeCategoryId ?? null,
    publishOptions: data.publishOptions ? (data.publishOptions as Prisma.InputJsonValue) : Prisma.DbNull,
  };
}

export function statusFor(action: PostData["action"]) {
  return action === "draft"
    ? ("DRAFT" as const)
    : action === "now"
      ? ("PUBLISHING" as const)
      : ("SCHEDULED" as const);
}

export function scheduledAtFor(data: PostData): Date | null {
  if (data.action === "schedule" && data.scheduledAt) {
    return new Date(data.scheduledAt);
  }
  return data.action === "now" ? new Date() : null;
}

/**
 * The post's data with its media checked to be this workspace's uploads
 * (assertWorkspaceMedia) and sizes read from storage (measureMedia).
 */
export async function withMeasuredMedia(
  workspaceId: string,
  data: PostData,
): Promise<PostData> {
  await assertWorkspaceMedia(workspaceId, data.media);
  return { ...data, media: await measureMedia(data.media) };
}

export function mediaCreate(data: PostData) {
  return data.media?.length
    ? {
        create: data.media.map((m, sortOrder) => ({
          sortOrder,
          type: m.type,
          url: m.url,
          storageKey: m.storageKey,
          title: m.title,
          role: m.role ?? "CONTENT",
          altText: m.altText,
          userTags: m.userTags ? (m.userTags as Prisma.InputJsonValue) : Prisma.DbNull,
          sizeBytes: m.sizeBytes,
        })),
      }
    : undefined;
}

/**
 * What the API returns for a post. Explicit selects rather than whole rows, so
 * a column added to Post later can't leak into responses by accident.
 */
export const apiPostSummarySelect = {
  id: true,
  status: true,
  approval: true,
  scheduledAt: true,
  title: true,
} satisfies Prisma.PostSelect;

export const apiPostDetailSelect = {
  ...apiPostSummarySelect,
  firstComment: true,
  publishOptions: true,
  targets: {
    select: {
      id: true,
      platform: true,
      status: true,
      permalink: true,
      externalPostId: true,
      error: true,
      publishedAt: true,
      commentId: true,
      commentError: true,
      commentedAt: true,
      enhancementError: true,
      enhancedAt: true,
    },
  },
} satisfies Prisma.PostSelect;

function findByIdempotencyKey(user: User, clientId: string, key: string) {
  return prisma.post.findFirst({
    where: {
      clientId,
      idempotencyKey: key,
      client: { workspaceId: user.workspaceId },
    },
  });
}

function isUniqueViolation(e: unknown): boolean {
  return (
    e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002"
  );
}

/**
 * Creates a post as `user`, who must already be authenticated by the caller
 * (the composer's server action, or an API key). The only way posts are made.
 *
 * `idempotencyKey` makes retries safe: a repeat with the same key for the same
 * client returns the original post (`created: false`) and creates nothing.
 * That matters most for `now`, where a duplicate would publish twice to a live
 * channel.
 *
 * Publishing still goes through the one existing path: `now` makes the post
 * due and sends it, and `schedule` is left for the /api/cron/publish sweep.
 * With `wait: false` the sending happens after the response, for a screen that
 * watches the post by itself.
 */
export async function createPostForUser(
  user: User,
  data: PostData,
  { idempotencyKey, via = "app", wait = true }: { idempotencyKey?: string; via?: PostOrigin; wait?: boolean } = {},
): Promise<{ post: Post; created: boolean }> {
  if (idempotencyKey) {
    const existing = await findByIdempotencyKey(
      user,
      data.clientId,
      idempotencyKey,
    );
    if (existing) return { post: existing, created: false };
  }

  const accounts = await resolveAccounts(user, data);
  // Its error messages name the account, and a YouTube name must not reach the
  // API or the AI connector.
  const hideName = via !== "app" && hidesYoutubeData(user);
  assertPostIsPublishable(
    accounts.map((a) =>
      hideName && a.platform === "YOUTUBE" ? { ...a, displayName: YOUTUBE_ACCOUNT_LABEL } : a,
    ),
    data,
  );

  if (data.action === "now" && (await isPublishingPaused())) {
    throw new ApiError(503, PAUSED_MESSAGE);
  }
  const overLimit = await limitProblem(user.workspaceId, "postsPerMonth");
  if (overLimit) throw new ApiError(403, overLimit);
  const measured = await withMeasuredMedia(user.workspaceId, data);
  const held = mustApprove(via, accounts.map((a) => a.platform), data.approvalMode, user.youtubeRuleExempt);
  // A held "now" can't publish yet: it waits, due immediately, for approval.
  const status = held && data.action === "now" ? ("SCHEDULED" as const) : statusFor(data.action);

  let post: Post;
  try {
    post = await prisma.post.create({
      data: {
        clientId: data.clientId,
        authorId: user.id,
        body: data.body,
        firstComment: data.firstComment,
        ...youtubeColumns(data),
        idempotencyKey,
        createdVia: via,
        requiresApproval: held,
        ...(held ? { approval: "PENDING" as const } : {}),
        status,
        link: data.link ?? undefined,
        poll: data.poll ?? undefined,
        scheduledAt: scheduledAtFor(data),
        media: mediaCreate(measured),
        targets: { create: buildTargets(accounts, data) },
      },
    });
  } catch (e) {
    // Two requests with the same key raced past the lookup above. The unique
    // index let exactly one win; hand the loser the winner's post.
    if (idempotencyKey && isUniqueViolation(e)) {
      const existing = await findByIdempotencyKey(
        user,
        data.clientId,
        idempotencyKey,
      );
      if (existing) return { post: existing, created: false };
    }
    throw e;
  }

  if (data.action === "now" && !held) {
    if (!wait) {
      await sendDuePostAfterResponse(post.id);
    } else {
      await sendDuePost(post.id);
      // Report where publishing actually landed, not the PUBLISHING it started as.
      post = await prisma.post.findUniqueOrThrow({ where: { id: post.id } });
    }
  }

  return { post, created: true };
}

/**
 * Deletes a post, only while it's DRAFT or SCHEDULED; anything further along
 * is a 409. Shared by DELETE /api/v1/posts/:id and the connector.
 */
export async function deletePostForUser(user: User, id: string): Promise<void> {
  // One conditional statement rather than check-then-delete: the publish
  // cron could otherwise claim the post between the two. A SCHEDULED post
  // can already have a target mid-upload (PROCESSING), so that's excluded
  // too - deleting under it would strand a live upload.
  const media = await prisma.mediaAsset.findMany({
    where: { postId: id, post: { client: { workspaceId: user.workspaceId } } },
    select: { url: true },
  });
  const { count } = await prisma.post.deleteMany({
    where: {
      id,
      client: { workspaceId: user.workspaceId },
      status: { in: ["DRAFT", "SCHEDULED"] },
      targets: { none: { status: "PROCESSING" } },
    },
  });
  if (count === 1) {
    await removeUnusedMediaAfterResponse(media.map((m) => m.url));
    return;
  }

  // Nothing was deleted - find out why, to answer 404 vs 409.
  const post = await prisma.post.findFirst({
    where: { id, client: { workspaceId: user.workspaceId } },
    select: { status: true },
  });
  if (!post) throw new ApiError(404, "Post not found.");
  throw new ApiError(
    409,
    post.status === "DRAFT" || post.status === "SCHEDULED"
      ? "This post is being published right now and can no longer be deleted."
      : `Only DRAFT or SCHEDULED posts can be deleted; this one is ${post.status}.`,
  );
}

type ApiTarget = {
  platform: Platform;
  permalink?: string | null;
  externalPostId?: string | null;
  error?: string | null;
  commentId?: string | null;
  commentError?: string | null;
  enhancementError?: string | null;
};

/**
 * YouTube data never leaves Cue through the API or the connector (YouTube API
 * Services policy: no API service over YouTube data). A YouTube target keeps
 * Cue's own status and times; its video id, link and YouTube's error text
 * are left out.
 */
export function withoutYoutubeData<T extends ApiTarget>(targets: T[]): T[] {
  return targets.map((t) =>
    t.platform === "YOUTUBE"
      ? {
          ...t,
          permalink: null,
          externalPostId: null,
          commentId: null,
          error: t.error ? "Publishing to YouTube failed. Open the post in Cue for details." : null,
          commentError: t.commentError ? "See Cue for details." : null,
          enhancementError: t.enhancementError ? "See Cue for details." : null,
        }
      : t,
  );
}

/** What the API and the connector call a YouTube account: never its channel name. */
export const YOUTUBE_ACCOUNT_LABEL = "YouTube channel";
