import crypto from "crypto";
import type { ApprovalStatus, Platform, Prisma, User } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { decrypt, encrypt } from "@/lib/crypto";
import { optInFeatureOn } from "@/lib/plans";
import { publishingOptionsSchema } from "@/lib/publishing-options";
import { DEFAULT_YOUTUBE_CATEGORY, YOUTUBE_CATEGORIES } from "@/lib/youtube-tags";
import { ApiError } from "@/lib/api";
import { appUrl, escapeHtml } from "@/lib/invites";
import { log } from "@/lib/log";
import { anyFileReplaced } from "@/lib/media";
import { COMMENT_PLATFORMS } from "@/lib/platforms";

// Post approvals.
//
// A post that needs approval can't publish until someone approves the exact
// content it will publish: an approval stores the content's fingerprint
// (contentHash), and any later change sends the post back to PENDING. People
// approve in Cue, or through a private link for one email address.
//
// How a link's approver proves the address is theirs:
// - The button in the email Cue sends carries a second secret (emailToken).
//   Opening it trusts that browser, so they approve in one click.
// - The copyable link (shown in the queue) asks for a 6-digit code emailed to
//   them. After one right code, that browser is trusted too.
// Trust is a signed cookie for that link only, until the link expires or is
// revoked. Every decision records the approver's email and how they proved it.
//
// YouTube posts made by the API or the AI connector always need approval
// (YouTube API Services policy: users keep final control over what's
// published, and actions need their prior, express consent).

export type PostOrigin = "app" | "api" | "connector";
export type ApprovalMode = "direct" | "approve";

/** A post can be edited, approved or sent back only before it starts going out. */
const EDITABLE = ["DRAFT", "SCHEDULED"] as const;
/** None of it has gone out or is going out. A post stays SCHEDULED until a run is done with all its accounts. */
export const NOT_STARTED = { none: { status: { in: ["PROCESSING", "PUBLISHED"] } } } satisfies Prisma.PostTargetListRelationFilter;

export const APPROVAL_LINK_DAYS = 7;
const CODE_MINUTES = 10;
const CODE_ATTEMPTS = 5;
const CODES_PER_HOUR = 5;
const CODE_COOLDOWN_MS = 60_000;
const CODE_JUST_SENT = "A code was just sent. Wait a minute before asking for another.";
const LINKS_PER_POST = 10;
const LINK_EMAILS_PER_DAY = 40;
const FROM = process.env.APPROVALS_FROM ?? process.env.INVITE_FROM ?? "Cue <invites@trycue.space>";

/**
 * Whether a post must be approved before it publishes. `exempt` is the
 * person's admin-set youtubeRuleExempt: their API and connector posts follow
 * the chosen mode like any post made in Cue.
 */
export function mustApprove(
  via: PostOrigin,
  platforms: readonly Platform[],
  mode?: ApprovalMode,
  exempt = false,
): boolean {
  return mode === "approve" || approvalLocked(via, platforms, exempt);
}

/** True when the API or the connector made this post and it targets YouTube: approval can't be switched off. */
export function approvalLocked(via: string, platforms: readonly Platform[], exempt = false): boolean {
  return !exempt && via !== "app" && platforms.includes("YOUTUBE");
}

/** Made by the API or the connector. The API's idempotency key marks the posts older than Post.createdVia. */
const madeOutsideCue = {
  OR: [{ createdVia: { not: "app" } }, { idempotencyKey: { not: null } }],
} satisfies Prisma.PostWhereInput;

/** Whether YouTube data is hidden from this person's API key and AI connector. */
export function hidesYoutubeData(user: { youtubeRuleExempt: boolean }): boolean {
  return !user.youtubeRuleExempt;
}

// ---------------------------------------------------------------------------
// Content fingerprint
// ---------------------------------------------------------------------------

function stable(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const hashSelect = {
  clientId: true,
  body: true,
  firstComment: true,
  title: true,
  youtubePrivacy: true,
  youtubeTags: true,
  youtubeCategoryId: true,
  publishOptions: true,
  link: true,
  poll: true,
  media: {
    orderBy: { sortOrder: "asc" },
    select: { type: true, url: true, storageKey: true, title: true, role: true, altText: true, userTags: true },
  },
  targets: { orderBy: { accountId: "asc" }, select: { accountId: true, bodyOverride: true } },
} satisfies Prisma.PostSelect;

type HashablePost = Prisma.PostGetPayload<{ select: typeof hashSelect }>;

/** hashSelect, plus the accounts to name in a review (for reviewOf). */
export const reviewSelect = {
  ...hashSelect,
  targets: {
    ...hashSelect.targets,
    select: { ...hashSelect.targets.select, platform: true, account: { select: { displayName: true } } },
  },
} satisfies Prisma.PostSelect;

/** hashSelect, plus when each file was added to the post (for anyFileReplaced). */
const checkSelect = {
  ...hashSelect,
  media: { ...hashSelect.media, select: { ...hashSelect.media.select, createdAt: true } },
} satisfies Prisma.PostSelect;

const pick = <T extends object>(from: T, keys: object) =>
  Object.fromEntries(Object.keys(keys).map((key) => [key, from[key as keyof T]]));

/**
 * A fingerprint of everything a post will publish. The time it goes out isn't
 * part of it. Only hashSelect's fields count, so a post loaded with more can be
 * passed as it is, with its media and accounts in hashSelect's order.
 */
export function hashPostContent(post: HashablePost): string {
  const content = {
    ...pick(post, hashSelect),
    media: post.media.map((m) => pick(m, hashSelect.media.select)),
    targets: post.targets.map((t) => pick(t, hashSelect.targets.select)),
  };
  return crypto.createHash("sha256").update(stable(content)).digest("hex");
}

export async function contentHash(postId: string): Promise<string | null> {
  const post = await prisma.post.findUnique({ where: { id: postId }, select: hashSelect });
  return post ? hashPostContent(post) : null;
}

/**
 * After an edit: if the post was approved and its content changed, send it
 * back to PENDING so the new version gets approved too.
 */
export async function resetApprovalIfChanged(postId: string): Promise<boolean> {
  const post = await prisma.post.findUnique({
    where: { id: postId },
    select: { approval: true, approvedHash: true, requiresApproval: true },
  });
  if (!post) return false;
  const hash = await contentHash(postId);
  const stale = post.approvedHash !== null && post.approvedHash !== hash;
  const neverApproved = post.requiresApproval && post.approval === "APPROVED" && post.approvedHash === null;
  if (!stale && !neverApproved) return false;
  await prisma.post.update({
    where: { id: postId },
    data: { approval: "PENDING", approvedHash: null, approvedAt: null, approvedBy: null },
  });
  return true;
}

/**
 * Removes an account, if `where` holds at that moment. Posts that were approved
 * with it stay approved: for the other accounts nothing has changed. False if
 * the account is still there.
 */
export async function removeAccount(accountId: string, where: Prisma.SocialAccountWhereInput): Promise<boolean> {
  return prisma.$transaction(
    async (tx) => {
      // Posts are locked before their accounts, as everywhere, so nobody waits for each other.
      await tx.$queryRaw`
        SELECT 1 FROM "Post" WHERE "status" <> 'PUBLISHED' AND "id" IN (SELECT "postId" FROM "PostTarget" WHERE "accountId" = ${accountId})
        ORDER BY "id" FOR UPDATE`;
      const approved = await tx.post.findMany({
        where: { status: { not: "PUBLISHED" }, approvedHash: { not: null }, targets: { some: { accountId } } },
        select: { ...hashSelect, id: true, approvedHash: true },
      });
      const { count } = await tx.socialAccount.deleteMany({ where: { ...where, id: accountId } });
      if (count === 0) return false;
      for (const post of approved) {
        if (post.approvedHash !== hashPostContent(post)) continue; // changed since: it has to be approved again
        const rest = { ...post, targets: post.targets.filter((t) => t.accountId !== accountId) };
        await tx.post.update({ where: { id: post.id }, data: { approvedHash: hashPostContent(rest) } });
      }
      return true;
    },
    { timeout: 20_000 },
  );
}

/**
 * The publish-time check: which of these posts can't go out now, and why.
 * "approval": the current content or files aren't the approved ones, so the
 * post went back to PENDING. "storage": storage didn't answer, so nobody knows
 * whether the files are still the approved ones. The approval stays.
 */
export async function postsHeldForApproval(postIds: string[]): Promise<Map<string, "approval" | "storage">> {
  const held = new Map<string, "approval" | "storage">();
  if (postIds.length === 0) return held;
  const posts = await prisma.post.findMany({
    where: {
      id: { in: postIds },
      OR: [
        { requiresApproval: true },
        // Set to "Publish directly", but someone was asked to approve it.
        { approvedHash: { not: null } },
        // The YouTube rule, however the post came to be due.
        { AND: [madeOutsideCue, { targets: { some: { platform: "YOUTUBE" } }, author: { youtubeRuleExempt: false } }] },
      ],
    },
    select: {
      ...checkSelect,
      id: true,
      status: true,
      updatedAt: true,
      approvedHash: true,
      approvedAt: true,
    },
  });
  // All at once: slow storage must not eat the publishing run's time.
  const checks = await Promise.all(posts.map(async (post) => ({
    post,
    replaced: await anyFileReplaced(post.media, post.approvedAt).catch((e) => {
      log.error("approvals", "couldn't check a post's files", { postId: post.id, err: e });
      return null;
    }),
  })));
  for (const { post, replaced } of checks) {
    const approved = post.approvedHash !== null && post.approvedHash === hashPostContent(post);
    if (approved && replaced === false) continue;
    if (approved && replaced === null) {
      held.set(post.id, "storage");
      continue;
    }
    if (replaced) log.warn("approvals", "post held: a file was replaced after it was added or approved", { postId: post.id });
    held.set(post.id, "approval");
    await prisma.$transaction(async (tx) => {
      // Changed since it was read: the next run looks at it again.
      const { count } = await tx.post.updateMany({
        where: { id: post.id, updatedAt: post.updatedAt },
        data: { approval: "PENDING", approvedHash: null, approvedAt: null, approvedBy: null },
      });
      if (count === 0 || (post.status !== "PUBLISHING" && post.status !== "FAILED")) return;
      // Held on a retry: back to where it can be approved again, with new tries.
      // Never an account another run has sent it to, or is sending it to now.
      const unsent = { in: ["SCHEDULED", "FAILED"] } satisfies Prisma.PostTargetWhereInput["status"];
      if (await tx.postTarget.count({ where: { postId: post.id, NOT: { status: unsent } } })) return;
      await tx.postTarget.updateMany({
        where: { postId: post.id, status: unsent },
        data: { status: "SCHEDULED", attempts: 0, error: null },
      });
      await tx.post.update({ where: { id: post.id }, data: { status: "SCHEDULED" } });
    }).catch((e) => {
      // One post's trouble must not end the run for the others. It's held
      // either way, and the next run tries this again.
      log.error("approvals", "couldn't send a post back for approval", { postId: post.id, err: e });
    });
  }
  return held;
}

/**
 * Puts a person's waiting YouTube posts from the API and the connector under
 * the approval rule, when an admin ends their exemption from it. The publisher
 * would hold them anyway; this way they can be approved before they're due.
 */
export async function holdExemptedPosts(authorId: string): Promise<number> {
  const { count } = await prisma.post.updateMany({
    where: {
      ...madeOutsideCue,
      authorId,
      status: { in: [...EDITABLE] },
      requiresApproval: false,
      approval: "APPROVED",
      approvedHash: null, // nobody has approved it
      targets: { some: { platform: "YOUTUBE" }, ...NOT_STARTED },
    },
    data: { requiresApproval: true, approval: "PENDING" },
  });
  return count;
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

const CHANGED = "This post changed while you were looking at it. Reload to see the latest version.";

/** Storage that doesn't answer doesn't stop an approval: the publisher checks the files again. */
const replacedSinceAdded = (files: Parameters<typeof anyFileReplaced>[0]) => anyFileReplaced(files).catch(() => false);

/** Records a decision and applies it to the post. `expectedHash` guards against approving content the person didn't see. */
export async function applyDecision(args: {
  postId: string;
  decision: ApprovalStatus;
  actorEmail: string;
  actorName?: string | null;
  via: "app" | "link" | "bulk";
  linkId?: string;
  verifiedBy?: Verification;
  note?: string | null;
  expectedHash?: string;
}): Promise<void> {
  const post = await prisma.post.findUnique({
    where: { id: args.postId },
    select: { ...checkSelect, updatedAt: true },
  });
  if (!post) throw new ApiError(404, "Post not found.");
  const hash = hashPostContent(post);
  if (args.expectedHash && args.expectedHash !== hash) throw new ApiError(409, CHANGED);
  const approved = args.decision === "APPROVED";
  if (approved && (await replacedSinceAdded(post.media))) {
    throw new ApiError(
      409,
      "A file in this post was replaced after it was added, so it can't be approved yet. Someone on the team has to open the post in Cue, check the file and save the post.",
    );
  }
  await prisma.$transaction(async (tx) => {
    // Nothing may have been saved, and the post may not have gone out, since the read above.
    const { count } = await tx.post.updateMany({
      where: { id: args.postId, updatedAt: post.updatedAt, status: { in: [...EDITABLE] }, targets: NOT_STARTED },
      data: {
        approval: args.decision,
        approvedHash: approved ? hash : null,
        approvedAt: approved ? new Date() : null,
        approvedBy: approved ? args.actorName || args.actorEmail : null,
      },
    });
    if (count !== 1) throw new ApiError(409, CHANGED);
    await tx.approvalEvent.create({
      data: {
        postId: args.postId,
        linkId: args.linkId,
        decision: args.decision,
        actorEmail: args.actorEmail,
        actorName: args.actorName ?? null,
        via: args.via,
        verifiedBy: args.verifiedBy ?? null,
        contentHash: hash,
        note: args.note?.trim() || null,
      },
    });
  });
}

// ---------------------------------------------------------------------------
// Approve all (admin-switched per workspace: OPT_IN_FEATURES.bulk_approve)
// ---------------------------------------------------------------------------

/** How many posts one "Approve all" can show and approve. */
export const BULK_APPROVE_MAX = 100;

/**
 * Waiting to go out, held only by the missing approval. Not drafts, not posts
 * someone asked to change, and not posts with no account left to publish to.
 */
function pendingScheduled(workspaceId: string, clientId?: string) {
  return {
    client: { workspaceId },
    clientId,
    status: "SCHEDULED",
    approval: "PENDING",
    scheduledAt: { not: null },
    targets: { some: { status: "SCHEDULED" } },
  } satisfies Prisma.PostWhereInput;
}

/** Someone outside was asked to decide and still can. */
const openLink = () => ({ revokedAt: null, expiresAt: { gt: new Date() } }) satisfies Prisma.ApprovalLinkWhereInput;

/** Unreadable options fail when the post publishes. They shouldn't take the Queue down. */
const readOptions = (post: Pick<HashablePost, "publishOptions">) =>
  publishingOptionsSchema.safeParse(post.publishOptions ?? {}).data ?? {};

const languageNames = new Intl.DisplayNames(["en"], { type: "language" });

/** Longer texts that go out too: the YouTube title and description in other languages, and LinkedIn's captions file. */
function otherTexts(post: Pick<HashablePost, "publishOptions">): { label: string; text: string }[] {
  const { youtube, linkedin } = readOptions(post);
  const texts = Object.entries(youtube?.localizations ?? {}).map(([code, { title, description }]) => {
    let language: string | undefined;
    try {
      language = languageNames.of(code);
    } catch {
      // The options accept some codes that Intl doesn't.
    }
    return { label: `In ${language ?? code}`, text: [title, description].filter(Boolean).join("\n") };
  });
  if (linkedin?.captionsSrt) texts.push({ label: "LinkedIn captions", text: linkedin.captionsSrt });
  return texts;
}

/**
 * Everything else the approval covers, in plain words: each setting that
 * changes what goes out and isn't already spelled out in the list.
 */
function otherSettings(post: Pick<HashablePost, "publishOptions" | "youtubeTags" | "youtubeCategoryId" | "media">): string[] {
  const { instagram: ig, youtube: yt, linkedin: li } = readOptions(post);
  const names = (list: string[]) => [...new Set(list)].map((name) => `@${name}`).join(", ");
  // What belongs to one file says which, by the number on its tile.
  const files = post.media.filter((m) => m.role !== "COVER");
  const perFile = files.flatMap((m, i) => {
    const file = files.length > 1 ? `file ${i + 1}: ` : "";
    const tagged = ((m.userTags as { username: string }[] | null) ?? []).map((t) => t.username);
    return [
      tagged.length && `${file}people tagged ${names(tagged)}`,
      m.type === "IMAGE" && m.altText && `${file}image description "${m.altText}"`,
    ];
  });
  const category = post.youtubeCategoryId ?? DEFAULT_YOUTUBE_CATEGORY;
  return [
    ig?.placement === "STORY" && "Instagram Story",
    ig?.trialReel && "trial Reel",
    ig?.shareToFeed === false && "Reel not shared to feed",
    ig?.collaborators?.length && `collaborators ${names(ig.collaborators)}`,
    ...perFile,
    ig?.locationId && "a location",
    ig?.audioName && `audio name "${ig.audioName}"`,
    ig?.thumbOffset !== undefined && "a chosen cover frame",
    (ig?.aiGenerated || yt?.containsSyntheticMedia) && "AI-made label",
    yt?.madeForKids && "made for kids",
    post.youtubeTags.length && `YouTube tags ${post.youtubeTags.join(", ")}`,
    category !== DEFAULT_YOUTUBE_CATEGORY &&
      `YouTube category ${YOUTUBE_CATEGORIES.find((c) => c.id === category)?.label ?? category}`,
    yt?.license === "creativeCommon" && "Creative Commons license",
    yt?.notifySubscribers === false && "subscribers not notified",
    yt?.embeddable === false && "embedding off",
    yt?.publicStatsViewable === false && "public statistics off",
    yt?.defaultLanguage && `language ${yt.defaultLanguage}`,
    yt?.recordingDate && `recorded ${yt.recordingDate.slice(0, 10)}`,
    li?.visibility === "CONNECTIONS" && "LinkedIn connections only",
    li?.disableReshares && "LinkedIn reshares off",
    li?.videoTitle && `LinkedIn video title "${li.videoTitle}"`,
  ].filter((setting): setting is string => typeof setting === "string" && setting !== "");
}

/**
 * What a person has to see to approve a post, with the fingerprint of exactly
 * that. Both come from one read of the post, so nobody approves a version they
 * weren't shown. The post's media and accounts have to be in hashSelect's order.
 */
export function reviewOf(post: Prisma.PostGetPayload<{ select: typeof reviewSelect }>) {
  const preview = post.media.find((m) => m.role === "COVER") ?? post.media.find((m) => m.role === "CONTENT");
  const file = post.media.find((m) => m.type === "DOCUMENT");
  return {
    hash: hashPostContent(post),
    title: post.title,
    body: post.body,
    firstComment: post.targets.some((t) => COMMENT_PLATFORMS.includes(t.platform)) ? post.firstComment : null,
    link: post.link as { url: string; title?: string; description?: string } | null,
    poll: post.poll as { question: string; options: string[]; duration?: string } | null,
    document: file ? file.title || "Document" : null,
    otherTexts: otherTexts(post),
    otherSettings: otherSettings(post),
    mediaCount: post.media.filter((m) => m.role !== "COVER").length,
    youtubePrivacy: post.youtubePrivacy ?? "public", // what the YouTube adapter uses when it isn't set
    accounts: post.targets.map(({ platform, account, bodyOverride }) => ({
      platform,
      displayName: account.displayName,
      bodyOverride: bodyOverride !== post.body ? bodyOverride : null,
    })),
    preview: preview ? { type: preview.type, url: preview.url } : null,
    files: post.media.map(({ type, url, role }) => ({ type, url, role })),
  };
}

export type PostReview = ReturnType<typeof reviewOf>;

/**
 * The posts "Approve all" would release, soonest first, with everything the
 * person needs to see before approving and the fingerprint of what they saw.
 */
export async function waitingForApproval(workspaceId: string, clientId?: string) {
  const where = pendingScheduled(workspaceId, clientId);
  const [posts, total] = await prisma.$transaction([
    prisma.post.findMany({
      where,
      orderBy: [{ scheduledAt: "asc" }, { id: "asc" }],
      take: BULK_APPROVE_MAX,
      select: {
        ...reviewSelect,
        id: true,
        scheduledAt: true,
        client: { select: { name: true, color: true } },
        approvalLinks: { where: openLink(), orderBy: { createdAt: "asc" }, select: { email: true } },
      },
    }),
    prisma.post.count({ where }),
  ]);

  const items = posts.map((post) => ({
    ...reviewOf(post),
    id: post.id,
    client: post.client,
    scheduledAt: post.scheduledAt!,
    sentTo: [...new Set(post.approvalLinks.map((l) => l.email))],
  }));
  return { items, total };
}

/**
 * Approves each post a signed-in member ticked in "Approve all", one record
 * per post. A post is skipped, never approved, if it isn't theirs, isn't
 * waiting any more, its content, files or time are no longer what they saw, or
 * a client they weren't told about has been asked to approve it since. Only the
 * Queue's Server Action calls this: the API, the connector and the mobile
 * API must not (a person keeps the final say over YouTube posts).
 */
export async function approveMany(
  user: User,
  items: { id: string; hash: string; scheduledAt: Date; sentTo: string[] }[],
) {
  const workspace = await prisma.workspace.findUnique({
    where: { id: user.workspaceId },
    select: { earlyFeatures: true },
  });
  if (!workspace || !optInFeatureOn(workspace, "bulk_approve")) {
    throw new ApiError(403, "Approve all is switched off for this workspace.");
  }

  const where = pendingScheduled(user.workspaceId);
  const posts = await prisma.post.findMany({
    where: { ...where, id: { in: items.map((item) => item.id) } },
    select: { ...checkSelect, id: true, scheduledAt: true, updatedAt: true },
  });
  const replaced = await Promise.all(posts.map((post) => replacedSinceAdded(post.media)));
  const current = new Map(posts.filter((_, i) => !replaced[i]).map((post) => [
    post.id, { scheduledAt: post.scheduledAt, updatedAt: post.updatedAt, hash: hashPostContent(post) },
  ]));
  const approved: string[] = [];
  const skipped: string[] = [];
  const failed: string[] = [];
  for (const { id, hash, scheduledAt, sentTo } of items) {
    const post = current.get(id);
    // The fingerprint leaves the time out, so a post moved to another time is caught here.
    if (!post || post.hash !== hash || post.scheduledAt?.getTime() !== scheduledAt.getTime()) {
      skipped.push(id);
      continue;
    }

    try {
      const changed = await prisma.$transaction(async (tx) => {
        // Also guard against an edit between the fingerprint check and the
        // write, and against a client link the person didn't see on the list.
        const result = await tx.post.updateMany({
          where: {
            ...where,
            id,
            updatedAt: post.updatedAt,
            approvalLinks: { none: { ...openLink(), email: { notIn: sentTo } } },
          },
          data: {
            approval: "APPROVED",
            approvedHash: hash,
            approvedAt: new Date(),
            approvedBy: user.name || user.email,
          },
        });
        if (result.count !== 1) return false;
        await tx.approvalEvent.create({
          data: {
            postId: id,
            decision: "APPROVED",
            actorEmail: user.email,
            actorName: user.name,
            via: "bulk",
            contentHash: hash,
          },
        });
        return true;
      });
      if (changed) approved.push(id);
      else skipped.push(id);
    } catch (e) {
      // This post's transaction rolled back. Continue with the rest of the selection.
      log.error("approvals", "approve all: a post failed", { postId: id, err: e });
      failed.push(id);
    }
  }
  return { approved, skipped, failed };
}

/** A member's decision in Cue. `expectedHash` is the fingerprint of what they were shown. */
export async function decideInApp(
  user: User,
  postId: string,
  decision: ApprovalStatus,
  expectedHash?: string,
): Promise<void> {
  const post = await prisma.post.findFirst({
    where: { id: postId, client: { workspaceId: user.workspaceId } },
    select: { id: true, status: true },
  });
  if (!post) throw new ApiError(404, "Post not found.");
  await applyDecision({
    postId: post.id,
    decision,
    actorEmail: user.email,
    actorName: user.name,
    via: "app",
    expectedHash,
  });
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

export function hashApprovalToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function approvalUrl(tokenEnc: string): string {
  return `${appUrl()}/approve/${decrypt(tokenEnc)}`;
}

export type LinkState = "open" | "expired" | "revoked";

export function linkState(l: { expiresAt: Date; revokedAt: Date | null }): LinkState {
  if (l.revokedAt) return "revoked";
  if (l.expiresAt.getTime() <= Date.now()) return "expired";
  return "open";
}

/** Creates a link for one approver and emails it to them. The post goes to PENDING if it was approved. */
export async function createApprovalLink(
  user: User,
  postId: string,
  email: string,
): Promise<{ link: string; emailed: boolean }> {
  const post = await prisma.post.findFirst({
    where: { id: postId, client: { workspaceId: user.workspaceId } },
    select: { id: true, status: true, approval: true, title: true, body: true, client: { select: { name: true } } },
  });
  if (!post) throw new ApiError(404, "Post not found.");
  if (!(EDITABLE as readonly string[]).includes(post.status)) {
    throw new ApiError(409, "Only drafts and scheduled posts can be sent for approval.");
  }
  const open = await prisma.approvalLink.count({
    where: { postId, revokedAt: null, expiresAt: { gt: new Date() } },
  });
  if (open >= LINKS_PER_POST) {
    throw new ApiError(429, "This post already has 10 open approval links. Revoke one first.");
  }

  if (post.approval === "APPROVED") {
    const { count } = await prisma.post.updateMany({
      where: { id: postId, status: { in: [...EDITABLE] }, targets: NOT_STARTED },
      data: { approval: "PENDING", approvedHash: null, approvedAt: null, approvedBy: null },
    });
    if (count === 0) {
      throw new ApiError(409, "This post is being published right now, so it can't be sent for approval.");
    }
  }

  const token = crypto.randomBytes(24).toString("base64url");
  const emailToken = crypto.randomBytes(24).toString("base64url");
  const row = await prisma.approvalLink.create({
    data: {
      postId,
      workspaceId: user.workspaceId,
      tokenHash: hashApprovalToken(token),
      emailTokenHash: hashApprovalToken(emailToken),
      tokenEnc: encrypt(token),
      email: email.toLowerCase(),
      createdByEmail: user.email,
      createdByName: user.name,
      expiresAt: new Date(Date.now() + APPROVAL_LINK_DAYS * 86_400_000),
    },
  });

  const link = `${appUrl()}/approve/${token}`;
  // Only ever in the email: it lets the approver decide without a code.
  const emailLink = `${appUrl()}/approve/e/${emailToken}`;
  const sentToday = await prisma.approvalLink.count({
    where: { workspaceId: user.workspaceId, createdAt: { gte: new Date(Date.now() - 86_400_000) } },
  });
  const emailed =
    sentToday <= LINK_EMAILS_PER_DAY &&
    (await sendMail({
      to: row.email,
      replyTo: user.email,
      // Fixed wording: names are user-chosen, and a subject is where phishing goes.
      subject: "A post is waiting for your approval on Cue",
      ...requestEmail({
        who: user.name || user.email.split("@")[0],
        client: post.client.name,
        what: post.title || post.body.slice(0, 120),
        link: emailLink,
        to: row.email,
      }),
    }).catch((e) => {
      log.error("approvals", "request email failed", { err: e });
      return false;
    }));
  if (!emailed && process.env.NODE_ENV !== "production") {
    // eslint-disable-next-line no-restricted-syntax -- Development only, and log would take the link out.
    console.info(`[approvals] dev: emailed link for ${row.email} is ${emailLink}`);
  }
  return { link, emailed };
}

export async function revokeApprovalLink(user: User, linkId: string): Promise<void> {
  await prisma.approvalLink.updateMany({
    where: { id: linkId, workspaceId: user.workspaceId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

/** The post's links and decisions, for the queue. */
export async function approvalActivity(workspaceId: string, postIds: string[]) {
  if (postIds.length === 0) return { links: [], events: [] };
  const [links, events] = await Promise.all([
    prisma.approvalLink.findMany({
      where: { workspaceId, postId: { in: postIds } },
      orderBy: { createdAt: "desc" },
      select: { id: true, postId: true, email: true, expiresAt: true, revokedAt: true, viewedAt: true, tokenEnc: true, createdAt: true },
    }),
    prisma.approvalEvent.findMany({
      where: { postId: { in: postIds }, post: { client: { workspaceId } } },
      orderBy: { createdAt: "desc" },
      select: { id: true, postId: true, decision: true, actorEmail: true, actorName: true, via: true, verifiedBy: true, note: true, createdAt: true },
    }),
  ]);
  return {
    links: links.map(({ tokenEnc, ...l }) => ({
      ...l,
      state: linkState(l),
      url: linkState(l) === "open" ? approvalUrl(tokenEnc) : null,
    })),
    events,
  };
}

// ---------------------------------------------------------------------------
// Trusted browsers
// ---------------------------------------------------------------------------

/** How a link's approver proved the email address is theirs. */
export type Verification = "email-link" | "code";

type TrustLink = { id: string; email: string; expiresAt: Date };

/** The cookie that trusts one browser for one link. Named from the link's token, so the page and its actions can find it. */
export function trustCookieName(token: string): string {
  return `cue_ap_${hashApprovalToken(token).slice(0, 16)}`;
}

/** Functional, not tracking: httpOnly, only sent to /approve pages, gone when the link expires. */
export function trustCookieOptions(link: { expiresAt: Date }) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/approve",
    expires: link.expiresAt,
  };
}

function trustKey(): Buffer {
  const secret = process.env.TOKEN_ENC_KEY;
  if (!secret) throw new Error("TOKEN_ENC_KEY is not set");
  // Derived, so this HMAC key is never the encryption key itself.
  return crypto.createHmac("sha256", secret).update("cue:approval-trust:v1").digest();
}

function trustSig(payload: string): string {
  return crypto.createHmac("sha256", trustKey()).update(payload).digest("base64url");
}

/** A signed value that trusts a browser for this link, its email, until the link expires. */
export function signTrust(link: TrustLink, via: Verification): string {
  const payload = Buffer.from(
    JSON.stringify({ l: link.id, e: link.email, x: link.expiresAt.getTime(), v: via }),
  ).toString("base64url");
  return `${payload}.${trustSig(payload)}`;
}

/** How this browser was verified for this link, or null if it isn't. */
export function verifyTrust(link: TrustLink, value: string | undefined | null): Verification | null {
  if (!value) return null;
  const [payload, sig] = value.split(".");
  if (!payload || !sig) return null;
  try {
    const want = Buffer.from(trustSig(payload));
    const given = Buffer.from(sig);
    if (want.length !== given.length || !crypto.timingSafeEqual(want, given)) return null;
    const t = JSON.parse(Buffer.from(payload, "base64url").toString()) as { l?: unknown; e?: unknown; x?: unknown; v?: unknown };
    if (t.l !== link.id || t.e !== link.email) return null;
    if (typeof t.x !== "number" || t.x <= Date.now()) return null;
    return t.v === "email-link" || t.v === "code" ? t.v : null;
  } catch {
    return null;
  }
}

/**
 * The emailed button. Trusts this browser for the link and sends it on to
 * the normal review page, so the address bar never shows the email-only
 * secret (people copy what's in the address bar).
 */
export async function openEmailedLink(emailToken: string): Promise<{
  to: string;
  trust?: { name: string; value: string; options: ReturnType<typeof trustCookieOptions> };
}> {
  if (!TOKEN_RE.test(emailToken)) return { to: "/approve/invalid" };
  const link = await prisma.approvalLink.findUnique({ where: { emailTokenHash: hashApprovalToken(emailToken) } });
  if (!link) return { to: "/approve/invalid" };
  const token = decrypt(link.tokenEnc);
  const to = `/approve/${token}`;
  if (linkState(link) !== "open") return { to };
  return {
    to,
    trust: { name: trustCookieName(token), value: signTrust(link, "email-link"), options: trustCookieOptions(link) },
  };
}

// ---------------------------------------------------------------------------
// The public review page
// ---------------------------------------------------------------------------

const TOKEN_RE = /^[A-Za-z0-9_-]{24,64}$/;

async function linkFor(token: string) {
  if (!TOKEN_RE.test(token)) return null;
  return prisma.approvalLink.findUnique({ where: { tokenHash: hashApprovalToken(token) } });
}

/** Everything the review page shows, or why it can't. `trust` is this browser's trust cookie, if any. */
export async function loadReview(token: string, trust?: string | null) {
  const link = await linkFor(token);
  if (!link) return { state: "invalid" as const };
  const state = linkState(link);
  if (state !== "open") return { state, expiresAt: link.expiresAt };

  const post = await prisma.post.findUnique({
    where: { id: link.postId },
    select: {
      ...hashSelect,
      id: true,
      status: true,
      approval: true,
      scheduledAt: true,
      approvedAt: true,
      approvedBy: true,
      client: { select: { name: true, color: true, workspace: { select: { suspendedAt: true } } } },
      targets: {
        orderBy: { accountId: "asc" },
        select: { accountId: true, bodyOverride: true, platform: true, account: { select: { displayName: true } } },
      },
    },
  });
  if (!post || post.client.workspace.suspendedAt) return { state: "invalid" as const };
  if (!link.viewedAt) {
    await prisma.approvalLink.update({ where: { id: link.id }, data: { viewedAt: new Date() } });
  }
  const lastEvent = await prisma.approvalEvent.findFirst({
    where: { postId: post.id },
    orderBy: { createdAt: "desc" },
    select: { decision: true, actorEmail: true, actorName: true, note: true, createdAt: true },
  });
  const { client, targets } = post;
  const decided = !(EDITABLE as readonly string[]).includes(post.status);
  return {
    state: "open" as const,
    hash: hashPostContent(post), // of the same read that's shown
    email: link.email,
    verified: verifyTrust(link, trust),
    from: link.createdByName || link.createdByEmail,
    expiresAt: link.expiresAt,
    closed: decided,
    post: {
      status: post.status,
      approval: post.approval,
      scheduledAt: post.scheduledAt,
      approvedBy: post.approvedBy,
      approvedAt: post.approvedAt,
      title: post.title,
      body: post.body,
      youtubePrivacy: post.youtubePrivacy ?? "public", // what the YouTube adapter uses when it isn't set
      link: post.link as { url: string; title?: string; description?: string } | null,
      poll: post.poll as { question: string; options: string[]; duration?: string } | null,
      otherTexts: otherTexts(post),
      otherSettings: otherSettings(post),
      client: { name: client.name, color: client.color },
      media: post.media.map((m) => ({ type: m.type, url: m.url, title: m.title, role: m.role })),
      targets: targets.map((t) => ({
        platform: t.platform,
        handle: t.account.displayName,
        body: t.bodyOverride ?? post.body,
        firstComment: COMMENT_PLATFORMS.includes(t.platform) ? post.firstComment : null,
      })),
    },
    lastEvent,
  };
}

function maskEmail(email: string): string {
  const [user, domain] = email.split("@");
  if (!domain) return email;
  const shown = user.length <= 2 ? user[0] : `${user.slice(0, 2)}`;
  return `${shown}${"•".repeat(Math.max(1, Math.min(6, user.length - shown.length)))}@${domain}`;
}

/** Emails a 6-digit code to the link's address. */
export async function sendReviewCode(token: string): Promise<{ sentTo: string }> {
  const link = await linkFor(token);
  if (!link || linkState(link) !== "open") throw new ApiError(410, "This approval link no longer works.");
  const now = Date.now();
  if (link.codeSentAt && now - link.codeSentAt.getTime() < CODE_COOLDOWN_MS) {
    throw new ApiError(429, CODE_JUST_SENT);
  }
  const windowOpen = link.codeWindowAt && now - link.codeWindowAt.getTime() < 3_600_000;
  const inWindow = windowOpen ? link.codesInWindow : 0;
  if (inWindow >= CODES_PER_HOUR) {
    throw new ApiError(429, "Too many codes for this link. Try again in an hour.");
  }
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  // Only if no code went out since the link was read: of several requests at
  // the same moment, one sends an email.
  const { count } = await prisma.approvalLink.updateMany({
    where: { id: link.id, codeSentAt: link.codeSentAt },
    data: {
      codeHash: codeHash(link.id, code),
      codeExpiresAt: new Date(now + CODE_MINUTES * 60_000),
      codeAttempts: 0,
      codeSentAt: new Date(now),
      codesInWindow: inWindow + 1,
      codeWindowAt: windowOpen ? link.codeWindowAt : new Date(now),
    },
  });
  if (!count) throw new ApiError(429, CODE_JUST_SENT);
  const sent = await sendMail({
    to: link.email,
    subject: "Your Cue approval code",
    ...codeEmail(code),
  }).catch((e) => {
    log.error("approvals", "code email failed", { err: e });
    // Without an answer in time it may still arrive, and then its code has to work.
    return e instanceof Error && e.name === "TimeoutError";
  });
  if (!sent) {
    if (process.env.NODE_ENV !== "production") {
      // eslint-disable-next-line no-restricted-syntax -- Development only: a code has no place in the server's log.
      console.info(`[approvals] dev: code for ${link.email} is ${code}`);
    } else {
      // As if nobody had asked: the next click tries again, and an earlier
      // code that did arrive still works.
      await prisma.approvalLink.updateMany({
        where: { id: link.id, codeSentAt: new Date(now) },
        data: {
          codeHash: link.codeHash,
          codeExpiresAt: link.codeExpiresAt,
          codeAttempts: link.codeAttempts,
          codeSentAt: link.codeSentAt,
          codesInWindow: link.codesInWindow,
          codeWindowAt: link.codeWindowAt,
        },
      });
      throw new ApiError(503, "We couldn't send the code. Try again in a few minutes.");
    }
  }
  return { sentTo: maskEmail(link.email) };
}

function codeHash(linkId: string, code: string): string {
  return crypto.createHash("sha256").update(`${linkId}:${code}`).digest("hex");
}

/**
 * Approves or asks for changes through a link. A trusted browser (`trust`)
 * decides straight away; otherwise the emailed `code` must be right. After a
 * right code the result carries a new trust value, so the caller can trust
 * this browser for the rest of the link's life.
 */
export async function decideOnLink(args: {
  token: string;
  code?: string;
  trust?: string | null;
  decision: "APPROVED" | "CHANGES_REQUESTED";
  note?: string;
  expectedHash: string;
}): Promise<{ trust?: string; expiresAt?: Date }> {
  const link = await linkFor(args.token);
  if (!link || linkState(link) !== "open") throw new ApiError(410, "This approval link no longer works.");
  const trusted = verifyTrust(link, args.trust);
  let verifiedBy = trusted;
  if (!verifiedBy) {
    if (!args.code) throw new ApiError(401, "Confirm your email with the 6-digit code first.");
    if (!link.codeHash || !link.codeExpiresAt || link.codeExpiresAt.getTime() < Date.now()) {
      throw new ApiError(400, "That code has expired. Ask for a new one.");
    }
    // Counted before it's compared, so guesses sent at the same moment can't
    // all be tried against one reading of the count. Only for the code that was
    // read: a newer one has tries of its own.
    const thisCode = { id: link.id, codeHash: link.codeHash };
    const { count } = await prisma.approvalLink.updateMany({
      where: { ...thisCode, codeAttempts: { lt: CODE_ATTEMPTS } },
      data: { codeAttempts: { increment: 1 } },
    });
    if (!count) throw new ApiError(429, "Too many wrong codes. Ask for a new one.");
    const given = Buffer.from(codeHash(link.id, args.code.trim()));
    const want = Buffer.from(link.codeHash);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
      throw new ApiError(400, "That code isn't right. Check the email and try again.");
    }
    // Only wrong codes count: a decision refused below can be sent again.
    await prisma.approvalLink.updateMany({ where: thisCode, data: { codeAttempts: { decrement: 1 } } });
    verifiedBy = "code";
  }
  const usedCode = !trusted;

  const post = await prisma.post.findUnique({
    where: { id: link.postId },
    select: {
      id: true,
      status: true,
      title: true,
      body: true,
      client: { select: { name: true } },
      author: { select: { email: true, name: true } },
    },
  });
  if (!post) throw new ApiError(404, "This post was deleted.");
  if (!(EDITABLE as readonly string[]).includes(post.status)) {
    throw new ApiError(409, "This post is already publishing or published, so it can't be changed here.");
  }
  if (args.decision === "CHANGES_REQUESTED" && !args.note?.trim()) {
    throw new ApiError(400, "Say what should change.");
  }

  await applyDecision({
    postId: post.id,
    decision: args.decision,
    actorEmail: link.email,
    via: "link",
    linkId: link.id,
    verifiedBy,
    note: args.note,
    expectedHash: args.expectedHash,
  });
  if (usedCode) {
    // One code, one decision; this browser is trusted from now on.
    await prisma.approvalLink.update({
      where: { id: link.id },
      data: { codeHash: null, codeExpiresAt: null, codeAttempts: 0 },
    });
  }

  await sendMail({
    to: post.author.email,
    subject: args.decision === "APPROVED" ? "A post was approved on Cue" : "Changes were requested on a post in Cue",
    ...decisionEmail({
      approved: args.decision === "APPROVED",
      who: link.email,
      client: post.client.name,
      what: post.title || post.body.slice(0, 120),
      note: args.note?.trim() || null,
      link: `${appUrl()}/queue`,
    }),
  }).catch((e) => log.error("approvals", "decision email failed", { err: e }));
  return usedCode ? { trust: signTrust(link, "code"), expiresAt: link.expiresAt } : {};
}

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

async function sendMail(m: { to: string; subject: string; html: string; text: string; replyTo?: string }): Promise<boolean> {
  const key = process.env.RESEND_API_KEY;
  if (!key) return false;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: FROM,
      to: [m.to],
      ...(m.replyTo ? { reply_to: m.replyTo } : {}),
      subject: m.subject,
      html: m.html,
      text: m.text,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    log.error("approvals", "Resend refused the email", { status: res.status, body: await res.text().catch(() => "") });
    return false;
  }
  return true;
}

function shell(inner: string): string {
  return `<!doctype html><html><body style="margin:0;background:#f6f4ef;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#15151f">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:40px 16px">
<table role="presentation" width="100%" style="max-width:480px;background:#ffffff;border:1px solid #e7e3da;border-radius:16px" cellpadding="0" cellspacing="0">
<tr><td style="padding:32px 32px 8px"><img src="${appUrl()}/brand/cue-logo-horizontal.png" alt="Cue" height="28" style="display:block"></td></tr>
${inner}
</table></td></tr></table></body></html>`;
}

function requestEmail(a: { who: string; client: string; what: string; link: string; to: string }) {
  const html = shell(`<tr><td style="padding:16px 32px 0">
<h1 style="margin:0 0 12px;font-size:22px;line-height:1.3;font-weight:600">${escapeHtml(a.who)} asked you to approve a post</h1>
<p style="margin:0 0 8px;font-size:15px;line-height:1.6;color:#4a4a57">For <strong>${escapeHtml(a.client)}</strong>:</p>
<p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:#4a4a57;border-left:3px solid #e7e3da;padding-left:12px">${escapeHtml(a.what)}</p>
<a href="${a.link}" style="display:inline-block;background:#6d4aff;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:10px">Review the post</a>
<p style="margin:24px 0 0;font-size:13px;line-height:1.6;color:#6b6b78">You'll see a preview of how it will look, then approve it or ask for changes. This button is only for <strong>${escapeHtml(a.to)}</strong>, so please don't forward this email. It works for ${APPROVAL_LINK_DAYS} days.</p>
</td></tr>
<tr><td style="padding:24px 32px 32px;font-size:12px;line-height:1.6;color:#8a8a96;border-top:1px solid #eeeae2">If the button doesn't work, paste this into your browser:<br><span style="word-break:break-all;color:#4a4a57">${a.link}</span><br><br>Not expecting this? You can ignore it. Nothing is published unless it's approved.</td></tr>`);
  const text = `${a.who} asked you to approve a post for ${a.client}:

${a.what}

Review it: ${a.link}

This link is only for ${a.to}, so please don't forward this email. It works for ${APPROVAL_LINK_DAYS} days. Not expecting this? Ignore it; nothing is published unless it's approved.`;
  return { html, text };
}

function codeEmail(code: string) {
  const html = shell(`<tr><td style="padding:16px 32px 32px">
<h1 style="margin:0 0 12px;font-size:22px;line-height:1.3;font-weight:600">Your approval code</h1>
<p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#4a4a57">Enter this code on the review page to confirm it's you. It works for ${CODE_MINUTES} minutes.</p>
<p style="margin:0;font-size:32px;letter-spacing:8px;font-weight:700">${code}</p>
<p style="margin:24px 0 0;font-size:12px;line-height:1.6;color:#8a8a96">Didn't ask for this? Ignore it. Nobody can approve without this code.</p>
</td></tr>`);
  return { html, text: `Your Cue approval code: ${code}\n\nIt works for ${CODE_MINUTES} minutes. Didn't ask for this? Ignore it.` };
}

function decisionEmail(a: { approved: boolean; who: string; client: string; what: string; note: string | null; link: string }) {
  const head = a.approved ? `${a.who} approved a post` : `${a.who} asked for changes`;
  const html = shell(`<tr><td style="padding:16px 32px 32px">
<h1 style="margin:0 0 12px;font-size:22px;line-height:1.3;font-weight:600">${escapeHtml(head)}</h1>
<p style="margin:0 0 8px;font-size:15px;line-height:1.6;color:#4a4a57">For <strong>${escapeHtml(a.client)}</strong>: ${escapeHtml(a.what)}</p>
${a.note ? `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#4a4a57;border-left:3px solid #e7e3da;padding-left:12px">${escapeHtml(a.note)}</p>` : ""}
<p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:#4a4a57">${a.approved ? "It will go out as scheduled." : "Edit the post, then send it for approval again."}</p>
<a href="${a.link}" style="display:inline-block;background:#6d4aff;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:10px">Open the queue</a>
</td></tr>`);
  const text = `${head} for ${a.client}: ${a.what}${a.note ? `\n\n"${a.note}"` : ""}\n\n${a.approved ? "It will go out as scheduled." : "Edit the post, then send it for approval again."}\n\n${a.link}`;
  return { html, text };
}
