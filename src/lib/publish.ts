import { after } from "next/server";
import { prisma } from "@/lib/prisma";
import { postsHeldForApproval } from "@/lib/approvals";
import { publishingOptions, instagramUserTagSchema } from "@/lib/publishing-options";
import { applyPublishingEnhancements } from "@/lib/publishing-enhancements";
import { COMMENT_PLATFORMS, getAdapter } from "@/lib/platforms";
import { failureText } from "@/lib/platforms/failure";
import { ensureFreshAccessToken } from "@/lib/tokens";
import { isPublishingPaused, PAUSED_MESSAGE } from "@/lib/platform-settings";
import { ApiError } from "@/lib/api";
import { log } from "@/lib/log";
import type { Platform, Post, PostTarget, Prisma } from "@prisma/client";
import type {
  PublishArticle,
  PublishPoll,
  YouTubePrivacy,
} from "@/lib/platforms/types";

export const MAX_ATTEMPTS = 3;

/**
 * Set once Cue is told to stop, by a deploy or a reboot. It starts no other
 * post or comment from then on: what is still due goes out from the next copy
 * of Cue. Not in a script, which would no longer end at Ctrl+C.
 */
let stopping = false;
if (process.env.NEXT_RUNTIME === "nodejs") {
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => (stopping = true));
}

// A target still PROCESSING this long after its post was due belongs to a run
// that died mid-publish (function timeout or crash). Nothing else would ever
// pick it up again, because only SCHEDULED targets are claimed.
const STALE_PROCESSING_MS = 20 * 60 * 1000;

/** No send takes this long: a target claimed longer ago isn't on its way any more. */
export const STUCK_AFTER_MS = 10 * 60 * 1000;

// A run publishes for this long, so the target in hand can still record its
// result before the function is killed. It claims no new target towards the end:
// with a few seconds left a post can only fail, and that costs it one of its tries.
const RUN_BUDGET_MS = 200 * 1000;
const CLAIM_UNTIL_MS = RUN_BUDGET_MS - 30 * 1000;

export const MAX_COMMENT_ATTEMPTS = 3;

// A first comment waits this long after its post went live: YouTube can refuse
// comments on a video it is still processing.
const COMMENT_DELAY_MS = 60 * 1000;

// A comment attempt claims its target by stamping claimedAt, which nothing
// else reads once a target is PUBLISHED. Other runs leave a claimed target
// alone for this long, longer than any run can live (300 s), so two
// overlapping runs never post the same comment twice. A failed attempt is
// retried once this has passed.
const COMMENT_CLAIM_MS = 6 * 60 * 1000;

// The scope each platform needs for comments, as SocialAccount.scopes records
// it. Accounts connected before first comments existed lack it until they
// reconnect, so their failures get RECONNECT_FOR_COMMENTS in front.
export const COMMENT_SCOPES: Partial<Record<Platform, string>> = {
  YOUTUBE: "youtube.force-ssl",
  INSTAGRAM: "instagram_business_manage_comments",
};
const RECONNECT_FOR_COMMENTS = "Reconnect this account to allow comments: ";
// Google's 403 for a token without the scope, e.g. when the user unticked it
// on the consent screen although the stored scopes list it.
const MISSING_SCOPE_ERROR =
  /insufficientPermissions|insufficient authentication scopes|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i;

// The link/poll columns are JSON - normalize them into typed publish inputs.
function linkToArticle(link: unknown): PublishArticle | undefined {
  if (!link || typeof link !== "object") return undefined;
  const l = link as { url?: string; title?: string; description?: string };
  return l.url
    ? { source: l.url, title: l.title, description: l.description }
    : undefined;
}
function jsonToPoll(poll: unknown): PublishPoll | undefined {
  if (!poll || typeof poll !== "object") return undefined;
  const p = poll as {
    question?: string;
    options?: string[];
    duration?: PublishPoll["duration"];
  };
  return p.question && p.options?.length
    ? {
        question: p.question,
        options: p.options,
        duration: p.duration ?? "THREE_DAYS",
      }
    : undefined;
}

/**
 * Core publishing engine. Finds due targets, publishes each, records results,
 * writes permanent PostHistory, and rolls up parent Post status. Then, with
 * whatever is left of the run budget, posts first comments (postFirstComments)
 * unless `firstComments` is false. With `postId`, only that post's targets.
 * Idempotent: targets are flipped to PROCESSING before sending.
 */
export async function publishDueTargets(
  now = new Date(),
  { firstComments = true, postId }: { firstComments?: boolean; postId?: string } = {},
): Promise<{
  processed: number;
  published: number;
  failed: number;
  /** First comments posted / failed; absent when the comment step didn't run. */
  commented?: number;
  commentsFailed?: number;
  /** True when a platform admin has paused publishing; nothing was sent. */
  paused?: boolean;
}> {
  // Paused from the admin panel: due posts stay SCHEDULED and go out on the
  // first run after it resumes.
  if (await isPublishingPaused()) {
    return { processed: 0, published: 0, failed: 0, paused: true };
  }
  const startedAt = Date.now();
  await releaseStaleTargets(now);
  await rollUpFinishedPosts();

  const due = await prisma.postTarget.findMany({
    where: {
      ...(postId && { postId }),
      status: "SCHEDULED",
      attempts: { lt: MAX_ATTEMPTS },
      // Only publish posts that are due, approved, and not a lingering draft.
      // Posts in review (PENDING / CHANGES_REQUESTED) are held back.
      // A suspended workspace's posts wait until it's unsuspended.
      post: {
        scheduledAt: { lte: now },
        approval: "APPROVED",
        status: { in: ["SCHEDULED", "PUBLISHING"] },
        client: { workspace: { suspendedAt: null } },
      },
    },
    include: {
      post: { include: { media: { orderBy: { sortOrder: "asc" } }, client: true } },
      account: true,
    },
    take: 50,
  });

  let published = 0;
  let failed = 0;
  const touched = new Set<string>();
  // Posts that need approval publish only the exact content that was
  // approved. Anything edited since goes back to PENDING and waits.
  const held = await postsHeldForApproval([...new Set(due.map((t) => t.postId))]);

  for (const target of due) {
    if (held.get(target.postId) === "approval") {
      touched.add(target.postId); // it may be partly out, and ends here
      continue;
    }
    // Out of time: leave the rest SCHEDULED for the next run.
    if (stopping || Date.now() - startedAt > CLAIM_UNTIL_MS) break;

    // Claim the target (optimistic lock on status, and on both as this run read
    // them: another run may have tried it meanwhile, or the post was moved or
    // sent back for review).
    const claim = await prisma.postTarget
      .updateMany({
        where: { id: target.id, status: "SCHEDULED", attempts: target.attempts, post: { updatedAt: target.post.updatedAt } },
        data: { status: "PROCESSING", attempts: { increment: 1 }, claimedAt: new Date() },
      })
      // The run goes on: posts it has sent still need their status, below.
      .catch((e) => log.error("publish", "couldn't claim a target", { targetId: target.id, err: e }));
    if (!claim?.count) continue; // changed, or someone else grabbed it
    touched.add(target.postId);

    try {
      if (held.has(target.postId)) throw new Error("Cue couldn't read this post's files from storage.");
      const adapter = getAdapter(target.platform);
      const result = await adapter.publish({
        deadline: startedAt + RUN_BUDGET_MS,
        body: target.bodyOverride ?? target.post.body,
        title: target.post.title ?? undefined,
        privacy:
          (target.post.youtubePrivacy as YouTubePrivacy | null) ?? undefined,
        tags: target.post.youtubeTags.length
          ? target.post.youtubeTags
          : undefined,
        categoryId: target.post.youtubeCategoryId ?? undefined,
        options: publishingOptions(target.post.publishOptions),
        cover: target.post.media.some((m) => m.role === "COVER") ? { type: "IMAGE", url: target.post.media.find((m) => m.role === "COVER")!.url } : undefined,
        media: target.post.media.filter((m) => m.role !== "COVER").map((m) => ({
          type: m.type,
          url: m.url,
          title: m.title ?? undefined,
          altText: m.altText ?? undefined,
          userTags: m.userTags ? instagramUserTagSchema.array().parse(m.userTags) : undefined,
        })),
        article: linkToArticle(target.post.link),
        poll: jsonToPoll(target.post.poll),
        // Refreshes short-lived tokens (YouTube/Google ~1h) right before use.
        accessToken: await ensureFreshAccessToken(target.account),
        externalId: target.account.externalId,
      });

      // Conditional, because the target can be gone by now: its post was
      // edited, deleted or disconnected while this upload ran. The post is
      // live either way, so the history below is still written.
      const recorded = await prisma.postTarget.updateMany({
        where: { id: target.id, status: "PROCESSING" },
        data: {
          status: "PUBLISHED",
          publishedAt: new Date(),
          externalPostId: result.externalPostId,
          permalink: result.permalink,
          error: null,
        },
      });
      if (recorded.count === 0) {
        log.warn("publish", "target went live, but was removed while publishing", {
          targetId: target.id,
          platform: target.platform,
          externalPostId: result.externalPostId,
        });
      }

      await prisma.postHistory.create({
        data: {
          workspaceId: target.post.client.workspaceId,
          clientId: target.post.clientId,
          clientName: target.post.client.name,
          platform: target.platform,
          externalPostId: result.externalPostId,
          permalink: result.permalink,
          publishedAt: new Date(),
        },
      });

      published++;
    } catch (err) {
      const message = failureText(err);
      log.error("publish", "target failed", { targetId: target.id, platform: target.platform, err });
      // Back to SCHEDULED for retry unless we've exhausted attempts. Nothing
      // here may throw: one target's trouble must not end the run for every
      // other workspace's posts.
      const exhausted = target.attempts + 1 >= MAX_ATTEMPTS;
      await prisma.postTarget
        .updateMany({
          where: { id: target.id, status: "PROCESSING" },
          data: {
            status: exhausted ? "FAILED" : "SCHEDULED",
            error: message.slice(0, 500),
          },
        })
        .catch((e) => log.error("publish", "couldn't record a failure", { targetId: target.id, err: e }));
      failed++;
    }
  }

  // Roll up parent post statuses for any posts touched.
  await rollUpEach(touched);

  // Comments come last and only on time to spare. Nothing they throw may
  // escape: by now this run has published posts and must report them.
  let comments: Awaited<ReturnType<typeof postFirstComments>> | undefined;
  if (firstComments && Date.now() - startedAt < RUN_BUDGET_MS) {
    try {
      comments = await postFirstComments(startedAt + RUN_BUDGET_MS);
    } catch (err) {
      log.error("publish", "first comments failed", { err });
    }
  }

  if (firstComments && Date.now() + 5_000 < startedAt + RUN_BUDGET_MS) {
    await applyPublishingEnhancements(startedAt + RUN_BUDGET_MS).catch((err) => log.error("publish", "enhancements failed", { err }));
  }
  return { processed: due.length, published, failed, ...comments };
}

/**
 * Posts each published target's first comment (Post.firstComment), stopping
 * once `deadline` (epoch ms) has passed. It runs at the end of every publish
 * sweep, so a comment goes out on the first sweep at least COMMENT_DELAY_MS
 * after its post went live.
 *
 * A target gets MAX_COMMENT_ATTEMPTS tries, across sweeps. A failure is only
 * written to commentError: the target and its post stay PUBLISHED.
 */
export async function postFirstComments(
  deadline = Date.now() + RUN_BUDGET_MS,
): Promise<{ commented: number; commentsFailed: number }> {
  const now = Date.now();
  const due = await prisma.postTarget.findMany({
    where: {
      status: "PUBLISHED",
      externalPostId: { not: null },
      platform: { in: COMMENT_PLATFORMS },
      commentedAt: null,
      commentAttempts: { lt: MAX_COMMENT_ATTEMPTS },
      publishedAt: { lte: new Date(now - COMMENT_DELAY_MS) },
      // Never tried, or the last attempt's claim has run out. (A first
      // attempt needs no claim check: the claim below can't succeed twice.)
      OR: [
        { commentAttempts: 0 },
        { claimedAt: { lt: new Date(now - COMMENT_CLAIM_MS) } },
      ],
      // A suspended workspace's comments wait, like its posts.
      post: {
        firstComment: { not: null },
        client: { workspace: { suspendedAt: null } },
      },
    },
    include: { post: { select: { firstComment: true } }, account: true },
    orderBy: { publishedAt: "asc" },
    take: 50,
  });

  let commented = 0;
  let commentsFailed = 0;

  for (const target of due) {
    if (stopping || Date.now() > deadline) break;
    const adapter = getAdapter(target.platform);
    const { externalPostId } = target;
    const text = target.post.firstComment;
    if (!adapter.comment || !externalPostId || !text) continue;

    // Count the attempt before sending anything. Matching on the attempt
    // count read above makes this the lock: if another run got here first,
    // the count has moved on and this claims nothing.
    const claim = await prisma.postTarget.updateMany({
      where: {
        id: target.id,
        status: "PUBLISHED",
        commentedAt: null,
        commentAttempts: target.commentAttempts,
      },
      data: { commentAttempts: { increment: 1 }, claimedAt: new Date() },
    });
    if (claim.count === 0) continue;

    let commentId: string;
    try {
      ({ commentId } = await adapter.comment({
        accessToken: await ensureFreshAccessToken(target.account),
        externalId: target.account.externalId,
        postExternalId: externalPostId,
        text,
      }));
    } catch (err) {
      const message = failureText(err);
      log.error("publish", "first comment failed", { targetId: target.id, platform: target.platform, err });
      await prisma.postTarget.update({
        where: { id: target.id },
        data: {
          commentError: commentErrorFor(
            target.platform,
            target.account.scopes,
            message,
          ),
        },
      });
      commentsFailed++;
      continue;
    }

    await prisma.postTarget.update({
      where: { id: target.id },
      data: { commentId, commentedAt: new Date(), commentError: null },
    });
    commented++;
  }

  return { commented, commentsFailed };
}

/** The stored commentError: says to reconnect when a missing scope is why. */
function commentErrorFor(
  platform: Platform,
  scopes: string | null,
  message: string,
): string {
  const scope = COMMENT_SCOPES[platform];
  const missingScope =
    scope !== undefined &&
    (!scopes?.includes(scope) || MISSING_SCOPE_ERROR.test(message));
  return ((missingScope ? RECONNECT_FOR_COMMENTS : "") + message).slice(0, 500);
}

/**
 * Hands back targets a dead run left in PROCESSING: retried if they have
 * attempts left, FAILED otherwise. Without this a single killed invocation
 * strands the post forever - it shows as "scheduled" and never publishes.
 */
async function releaseStaleTargets(now: Date): Promise<void> {
  const stale = staleProcessingWhere(now, STALE_PROCESSING_MS);
  const error = "A previous publish attempt did not finish.";
  const failed = await prisma.postTarget.updateMany({
    where: { ...stale, attempts: { gte: MAX_ATTEMPTS } },
    data: { status: "FAILED", error },
  });
  const retried = await prisma.postTarget.updateMany({
    where: { ...stale, attempts: { lt: MAX_ATTEMPTS } },
    data: { status: "SCHEDULED", error },
  });
  if (failed.count || retried.count) {
    log.warn("publish", "released stale targets", { retried: retried.count, failed: failed.count });
  }
}

/**
 * PROCESSING targets claimed longer ago than `ageMs`. Judged by the claim
 * time, not the due time: a post held back by a pause or a suspension is
 * long overdue the moment a run picks it up, and must not look abandoned
 * while that run is still uploading it. Targets claimed before claimedAt
 * existed fall back to the due time.
 */
export function staleProcessingWhere(now: Date, ageMs: number): Prisma.PostTargetWhereInput {
  const before = new Date(now.getTime() - ageMs);
  return {
    status: "PROCESSING",
    OR: [
      { claimedAt: { lt: before } },
      { claimedAt: null, post: { scheduledAt: { lt: before } } },
    ],
  };
}

export async function rollUpPostStatus(postId: string): Promise<void> {
  // Read again if the post changes before the write, for example because
  // another run sent it back for approval.
  for (let tries = 0; tries < 5; tries++) {
    const post = await prisma.post.findUnique({
      where: { id: postId },
      select: { updatedAt: true, status: true, scheduledAt: true, approval: true, targets: { select: { status: true } } },
    });
    if (!post) return;
    // Every account it was for is disconnected. Only a post that was on its
    // way out has to stop: nothing else would ever end that.
    if (post.targets.length === 0 && post.status !== "PUBLISHING") return;

    const statuses = post.targets.map((t) => t.status);
    // Saved again before any of it was sent, as a draft or for later: so it stays that.
    const later = post.status === "DRAFT" || (post.status === "SCHEDULED" && post.scheduledAt !== null && post.scheduledAt > new Date());
    if (later && statuses.every((s) => s === "SCHEDULED")) return;

    const allPublished = statuses.length > 0 && statuses.every((s) => s === "PUBLISHED");
    const anyPublished = statuses.some((s) => s === "PUBLISHED");
    const anyPending = statuses.some(
      (s) => s === "SCHEDULED" || s === "PROCESSING",
    );
    const unapproved = post.approval !== "APPROVED" && !statuses.includes("PROCESSING");
    // Nobody can approve a post that is partly out. The accounts that still wait don't get it, and say why.
    if (unapproved && anyPublished && statuses.includes("SCHEDULED")) {
      await prisma.postTarget.updateMany({
        where: { postId, status: "SCHEDULED", post: { approval: { not: "APPROVED" } } },
        data: { status: "FAILED", attempts: MAX_ATTEMPTS, error: "Not sent, because the post isn't approved any more. Duplicate it in the calendar to send it here." },
      });
      continue;
    }
    // Waits for approval, and none of it went out: as PUBLISHING nobody could approve it.
    const waiting = unapproved && !anyPublished;

    let status: Post["status"];
    if (allPublished) status = "PUBLISHED";
    else if (anyPending) status = waiting ? "SCHEDULED" : "PUBLISHING";
    else if (anyPublished) status = "PARTIAL";
    else status = "FAILED";
    // No write: it would make a run that is sending the post skip its other accounts.
    if (status === post.status) return;

    // updateMany: the post may have been deleted since it was read.
    const { count } = await prisma.post.updateMany({
      where: { id: postId, updatedAt: post.updatedAt },
      data: { status },
    });
    if (count > 0) return;
  }
}

/** One post's trouble doesn't end this for the others. */
async function rollUpEach(postIds: Iterable<string>): Promise<void> {
  for (const postId of postIds) {
    await rollUpPostStatus(postId).catch((e) => log.error("publish", "post status not rolled up", { postId, err: e }));
  }
}

/**
 * Posts with nothing left to send, or nothing that may still go out, that don't
 * say how it went: the run that sent them was killed before it wrote that, or
 * the account they waited for is gone. No run would ever look at them again.
 */
export async function rollUpFinishedPosts(which: Prisma.PostWhereInput = {}): Promise<void> {
  const posts = await prisma.post.findMany({
    where: {
      ...which,
      OR: [
        {
          targets: { none: { status: { in: ["SCHEDULED", "PROCESSING"] } } },
          // A planned post that has lost all its accounts stays planned.
          OR: [{ status: "PUBLISHING" }, { status: "SCHEDULED", targets: { some: {} } }],
        },
        {
          approval: { not: "APPROVED" },
          targets: { none: { status: "PROCESSING" } },
          // A planned post that waits for approval, and hasn't begun, is as it should be.
          OR: [{ status: "PUBLISHING" }, { status: "SCHEDULED", targets: { some: { status: "PUBLISHED" } } }],
        },
      ],
    },
    select: { id: true },
    take: 50,
  });
  await rollUpEach(posts.map((post) => post.id));
}

/** Whether the publisher would hold this post now. If so, it's back among those that wait for approval. */
export async function waitsForApproval(postId: string): Promise<boolean> {
  const approved = await prisma.post.count({ where: { id: postId, approval: "APPROVED" } });
  if (approved && (await postsHeldForApproval([postId])).get(postId) !== "approval") return false;
  await rollUpPostStatus(postId);
  return true;
}

/**
 * Makes a post due now, with new tries for the accounts that failed. Refused,
 * with the reason, when it can't go out; the post then says where it stands.
 */
async function makeDueNow(postId: string): Promise<void> {
  if (await isPublishingPaused()) throw new ApiError(503, PAUSED_MESSAGE);
  // Never bypass the approval gate - otherwise the post flips to PUBLISHING but
  // publishDueTargets skips it, leaving it stuck with no recovery in the UI.
  // The same when no account is left to send it to. Both are checked in the
  // write itself: either may change meanwhile.
  const held = (await postsHeldForApproval([postId])).get(postId) === "approval";
  const unsent = { in: ["SCHEDULED", "FAILED"] } satisfies Prisma.PostTargetWhereInput["status"];
  // Both writes or neither: nothing would ever send a post that is PUBLISHING with failed accounts only.
  const due = !held && (await prisma.$transaction(async (tx) => {
    const { count } = await tx.post.updateMany({
      where: { id: postId, approval: "APPROVED", targets: { some: { status: unsent } } },
      data: { status: "PUBLISHING", scheduledAt: new Date() },
    });
    if (count === 0) return false;
    // Reset attempts so previously-FAILED targets actually re-enter the due set.
    await tx.postTarget.updateMany({
      where: { postId, status: unsent },
      data: { status: "SCHEDULED", attempts: 0, error: null },
    });
    return true;
  }));
  if (!due) {
    await rollUpPostStatus(postId);
    const post = await prisma.post.findUnique({
      where: { id: postId },
      select: { status: true, approval: true, _count: { select: { targets: true } } },
    });
    throw new ApiError(
      409,
      held || post?.approval !== "APPROVED"
        ? post?.status === "PARTIAL"
          ? "This post isn't approved any more, and part of it is out. Duplicate it in the calendar to send it to the other accounts."
          : "This post is awaiting approval - approve it before publishing."
        : post._count.targets
          ? "This post has already gone out, or is going out right now."
          : "None of this post's accounts is connected any more.",
    );
  }
}

/**
 * Sends one post that is due now, and waits until that's done. No first
 * comments: a post just published isn't due for one yet, the next cron sweep
 * posts it. Only this post: other workspaces' due posts belong to the sweep,
 * not to someone's "Post now".
 */
export async function sendDuePost(postId: string): Promise<void> {
  try {
    await publishDueTargets(new Date(Date.now() + 1000), { firstComments: false, postId });
  } finally {
    // Also when nothing was sent, because another run was quicker or the
    // approval was taken back: the post must not stay PUBLISHING for that.
    await rollUpPostStatus(postId);
  }
}

// For LinkedIn and YouTube, Cue downloads the video or document first and holds
// it in memory. Only this many posts with one are sent after a response at once:
// the next ones wait here, or go out with the next sweep.
const LARGE_AT_ONCE = 2;
let large = 0;
const line: (() => void)[] = [];

/** Whether Cue has to hold a video or document to send this post. Instagram fetches its files itself. */
async function isLarge(postId: string): Promise<boolean> {
  const targets = await prisma.postTarget.count({
    where: { postId, status: "SCHEDULED", platform: { not: "INSTAGRAM" }, post: { media: { some: { type: { not: "IMAGE" } } } } },
  });
  return targets > 0;
}

/** Runs `send` as soon as fewer than LARGE_AT_ONCE others are running. */
async function inLine(send: () => Promise<void>): Promise<void> {
  if (large >= LARGE_AT_ONCE) await new Promise<void>((mine) => line.push(mine));
  else large++;
  try {
    await send();
  } finally {
    const next = line.shift();
    if (next) next();
    else large--;
  }
}

/**
 * sendDuePost once the response has gone out: a video can take minutes, and
 * whoever pressed "Post now" can leave the page meanwhile. If Cue stops in
 * between, the post is still due and the next sweep sends it. Outside a
 * request (scripts, tests) there is no "after", so it's sent now.
 */
export async function sendDuePostAfterResponse(postId: string): Promise<void> {
  const send = async () => {
    try {
      if (await isLarge(postId)) await inLine(() => sendDuePost(postId));
      else await sendDuePost(postId);
    } catch (e) {
      log.error("publish", "post not sent after the response", { postId, err: e });
    }
  };
  try {
    after(send);
  } catch {
    await send();
  }
}

/** Sends a post again that didn't go out everywhere (Retry). A refusal comes at once, the sending after the response. */
export async function publishPostNow(postId: string): Promise<void> {
  await makeDueNow(postId);
  await sendDuePostAfterResponse(postId);
}

export type DueTarget = PostTarget & { post: Post };
