"use server";

import { closeContactAutomations } from "@/lib/automations/handoff";
import { recoverableComments, queueRecoveredComments } from "@/lib/automations/recovery";
import { Prisma } from "@prisma/client";
import { automationSettingsSchema } from "@/lib/automations/settings";
import { trackedLink } from "@/lib/automations/clicks";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireUser } from "@/lib/auth";
import { ApiError } from "@/lib/api";
import { cut } from "@/lib/cut";
import { toResult } from "@/lib/to-result";
import { workspaceFeatureAvailable, workspaceHasFeature } from "@/lib/plans";
import { ensureFreshAccessToken } from "@/lib/tokens";
import {
  hasAutomationScopes,
  LIMITS,
  type AutomationPreset,
} from "@/lib/automations/config";
import { cleanKeywords } from "@/lib/automations/match";
import { presetFromIdea } from "@/lib/automations/preset";
import { listRecentMedia, InstagramApiError } from "@/lib/automations/instagram-api";
import { pollAccount, processRun } from "@/lib/automations/engine";
import { aiEnabled, draftAutomation, writeDmVariants as writeVariants } from "@/lib/ai";

// Instagram comment automations (src/app/(app)/automations). Every action is
// scoped to the caller's workspace and refused while the feature is off.

async function automationUser() {
  const user = await requireUser();
  // Launched, or unlocked early for this workspace (Admin → Users).
  if (!(await workspaceFeatureAvailable(user.workspaceId, "ig_automations"))) {
    throw new ApiError(403, "Instagram automations aren't available yet.");
  }
  if (!(await workspaceHasFeature(user.workspaceId, "ig_automations"))) {
    throw new ApiError(403, "Instagram automations are switched off for this workspace.");
  }
  return user;
}

/** An Instagram account in the caller's workspace that has comment access. */
async function ownedAccount(workspaceId: string, accountId: string) {
  const account = await prisma.socialAccount.findFirst({
    where: { id: idSchema.parse(accountId), platform: "INSTAGRAM", client: { workspaceId } },
  });
  if (!account) throw new ApiError(404, "Instagram account not found.");
  if (!hasAutomationScopes(account.scopes)) {
    throw new ApiError(
      400,
      `Reconnect ${account.displayName} and allow comment and message access first.`,
    );
  }
  return account;
}

// Every export is a public POST endpoint and TypeScript types don't exist at
// runtime, so each argument is parsed before it reaches a query (an object
// where an id belongs would read as a filter matching every row).
const idSchema = z.string().min(1).max(100);

const optionalText = (max: number, what: string) =>
  z
    .string()
    .trim()
    .max(max, `${what} is over ${max} characters.`)
    .nullish()
    .transform((v) => v || null);

const ruleSchema = z
  .object({
    accountId: z.string().min(1, "Pick an Instagram account.").max(100),
    name: z.string().trim().min(1, "Give the automation a name.").max(LIMITS.name),
    enabled: z.boolean(),
    settings: automationSettingsSchema.optional(),
    nextPost: z.boolean().optional(),
    startsAt: z.string().datetime({ offset: true }).nullish(),
    endsAt: z.string().datetime({ offset: true }).nullish(),
    trigger: z.enum(["COMMENT", "STORY_REPLY", "DM_KEYWORD"]),
    scope: z.enum(["ANY_POST", "ONE_POST"]),
    media: z
      .object({
        id: z.string().min(1).max(100),
        permalink: z.string().max(2000).nullish(),
        caption: z.string().max(5000).nullish(),
        thumbUrl: z.string().max(4000).nullish(),
      })
      .nullish(),
    postId: idSchema.nullish(),
    matchMode: z.enum(["WORD", "CONTAINS", "ANY_COMMENT"]),
    fuzzy: z.boolean(),
    keywords: z
      .array(z.string().max(LIMITS.keywordLength, "Keep each keyword short."))
      .max(LIMITS.keywords, `Up to ${LIMITS.keywords} keywords.`),
    replies: z
      .array(
        z.string().trim().max(LIMITS.replyLength, `Keep replies under ${LIMITS.replyLength} characters.`),
      )
      .max(LIMITS.replies, `Up to ${LIMITS.replies} reply variations.`)
      .transform((list) => list.filter(Boolean)),
    dmText: optionalText(LIMITS.dmLength, "The DM"),
    dmVariants: z
      .array(z.string().trim().max(LIMITS.dmLength, `Keep DMs under ${LIMITS.dmLength} characters.`))
      .max(LIMITS.dmVariants, `Up to ${LIMITS.dmVariants} DM variations.`)
      .transform((list) => list.filter(Boolean)),
    rotateEvery: z.number().int().min(1).max(1000),
    dmButtonLabel: optionalText(LIMITS.buttonLabel, "The button label"),
    dmButtonUrl: optionalText(2000, "The button link"),
    oncePerPerson: z.boolean(),
    followGate: z.boolean(),
    gateText: optionalText(LIMITS.dmLength, "The first DM"),
    collect: z.enum(["EMAIL", "PHONE"]).nullish().transform((v) => v ?? null),
    askText: optionalText(LIMITS.dmLength, "The question"),
    followUpText: optionalText(LIMITS.dmLength, "The follow-up"),
    followUpMinutes: z
      .number()
      .int()
      .min(1)
      .max(LIMITS.followUpMaxMinutes, "The follow-up has to go within 23 hours."),
    holdWords: z
      .array(z.string().max(LIMITS.keywordLength))
      .max(LIMITS.holdWords, `Up to ${LIMITS.holdWords} hold words.`),
    aiModeration: z.boolean(),
  })
  .superRefine((v, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: "custom", message });
    if (v.matchMode !== "ANY_COMMENT" && cleanKeywords(v.keywords).length === 0) {
      issue("Add at least one keyword, or trigger on every comment.");
    }
    if (!v.dmText && v.replies.length === 0) {
      issue("Add a public reply, a DM, or both.");
    }
    if (v.trigger !== "COMMENT" && !v.dmText) {
      issue("Story-reply and DM automations answer with a DM, so add one.");
    }
    if (!v.dmText && (v.followGate || v.collect || v.settings?.openingDm)) {
      issue("The follow gate and questions lead to a DM, so add one.");
    }
    if (v.followUpText && !v.followGate && !v.collect && !v.settings?.openingDm) {
      issue("A follow-up only goes to someone part-way through: turn on the follow gate or a question.");
    }
    if (!v.dmText && (v.dmButtonLabel || v.dmButtonUrl)) {
      issue("A link button needs a DM to sit under.");
    }
    if (!!v.dmButtonLabel !== !!v.dmButtonUrl) {
      issue("A link button needs both a label and a link.");
    }
    if (v.dmButtonUrl) {
      let ok = false;
      try {
        const url = new URL(v.dmButtonUrl);
        ok = url.protocol === "https:" && !url.username && !url.password;
      } catch {}
      if (!ok) issue("The button link must be a full https:// address.");
    }
    if (v.trigger === "COMMENT" && v.scope === "ONE_POST" && !v.media && !v.postId && !v.nextPost) {
      issue("Pick the post this automation watches.");
    }
    if (v.startsAt && v.endsAt && new Date(v.startsAt) >= new Date(v.endsAt)) issue("End the campaign after its start time.");
    if (v.nextPost && v.trigger !== "COMMENT") issue("Next post is only available for comment triggers.");
    if (v.settings?.trackClicks && !v.dmButtonUrl) issue("Link tracking needs a DM link button.");
    if (v.settings?.trackClicks && v.dmButtonUrl) {
      if (!(process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL) || !process.env.TOKEN_ENC_KEY) issue("Link tracking is not configured on this server.");
      else if (trackedLink("c".repeat(30), v.dmButtonUrl).length > 2000) issue("Shorten the destination URL to track this link (up to 1,200 characters recommended).");
    }
  });

export type AutomationInput = z.input<typeof ruleSchema>;

export async function saveAutomation(id: string | null, input: AutomationInput) {
  return toResult(async () => {
    const user = await automationUser();
    const ruleId = id === null ? null : idSchema.parse(id);
    const data = ruleSchema.parse(input);
    const account = await ownedAccount(user.workspaceId, data.accountId);

    // Which post: one of the account's Instagram posts, or a Cue post that
    // will publish to this account (its media id is filled in when it does).
    let target = {
      mediaId: null as string | null,
      mediaPermalink: null as string | null,
      mediaCaption: null as string | null,
      mediaThumbUrl: null as string | null,
      postId: null as string | null,
    };
    const onePost = data.trigger === "COMMENT" && data.scope === "ONE_POST" && !data.nextPost;
    if (onePost && data.postId) {
      const post = await prisma.post.findFirst({
        where: { id: data.postId, clientId: account.clientId },
        select: {
          id: true,
          body: true,
          targets: {
            where: { accountId: account.id },
            select: { status: true, externalPostId: true, permalink: true },
          },
        },
      });
      const igTarget = post?.targets[0];
      if (!post || !igTarget) {
        throw new ApiError(400, `That post isn't going to ${account.displayName}.`);
      }
      target = {
        mediaId: igTarget.status === "PUBLISHED" ? igTarget.externalPostId : null,
        mediaPermalink: igTarget.permalink,
        mediaCaption: cut(post.body, 300),
        mediaThumbUrl: null,
        postId: post.id,
      };
    } else if (onePost && data.media) {
      target = {
        mediaId: data.media.id,
        mediaPermalink: data.media.permalink ?? null,
        mediaCaption: data.media.caption ? cut(data.media.caption, 300) : null,
        mediaThumbUrl: data.media.thumbUrl ?? null,
        postId: null,
      };
    }

    const fields = {
      clientId: account.clientId,
      accountId: account.id,
      name: data.name,
      enabled: data.enabled,
      trigger: data.trigger,
      // Story replies and DMs aren't on a post.
      scope: data.trigger === "COMMENT" ? (data.nextPost ? "ONE_POST" as const : data.scope) : ("ANY_POST" as const),
      nextPost: data.trigger === "COMMENT" && !!data.nextPost,
      startsAt: data.startsAt ? new Date(data.startsAt) : null,
      endsAt: data.endsAt ? new Date(data.endsAt) : null,
      settings: (data.settings ?? {}) as Prisma.InputJsonValue,
      ...target,
      matchMode: data.matchMode,
      fuzzy: data.fuzzy,
      keywords: data.matchMode === "ANY_COMMENT" ? [] : cleanKeywords(data.keywords),
      // A public reply only exists for a comment.
      replies: data.trigger === "COMMENT" ? data.replies : [],
      dmText: data.dmText,
      dmVariants: data.dmText ? data.dmVariants : [],
      rotateEvery: data.rotateEvery,
      dmButtonLabel: data.dmText ? data.dmButtonLabel : null,
      dmButtonUrl: data.dmText ? data.dmButtonUrl : null,
      oncePerPerson: data.oncePerPerson,
      followGate: data.followGate,
      gateText: data.followGate || data.settings?.openingDm ? data.gateText : null,
      collect: data.collect,
      askText: data.collect ? data.askText : null,
      followUpText: data.followUpText,
      followUpMinutes: data.followUpMinutes,
      holdWords: cleanKeywords(data.holdWords),
      aiModeration: data.aiModeration && aiEnabled(),
    };

    let savedId: string;
    if (ruleId) {
      const existing = await prisma.automationRule.findFirst({
        where: { id: ruleId, client: { workspaceId: user.workspaceId } },
        select: { id: true, enabled: true, accountId: true, nextPost: true, mediaId: true, mediaPermalink: true, mediaCaption: true, mediaThumbUrl: true },
      });
      if (!existing) throw new ApiError(404, "Automation not found.");
      // Moving a rule would take its counts and history to another client.
      if (existing.accountId !== account.id) {
        throw new ApiError(400, "An automation stays on its account. Duplicate it to use it on another one.");
      }
      const keepNextPost = existing.nextPost && fields.nextPost && existing.mediaId;
      const mediaId = keepNextPost ? existing.mediaId : fields.mediaId;
      await prisma.automationRule.update({
        where: { id: existing.id },
        data: {
          ...fields,
          ...(keepNextPost ? { mediaId: existing.mediaId, mediaPermalink: existing.mediaPermalink, mediaCaption: existing.mediaCaption, mediaThumbUrl: existing.mediaThumbUrl } : {}),
          mediaMissingSince: mediaId && existing.mediaId === mediaId ? undefined : null,
          // Switched back on: start from now, not from before it was off.
          ...(!existing.enabled && data.enabled
            ? { activeSince: new Date(), mediaMissingSince: null }
            : {}),
          // Its next post is one from now on, not one from since it was switched on.
          ...(fields.nextPost && !existing.nextPost ? { activeSince: new Date() } : {}),
        },
      });
      savedId = existing.id;
    } else {
      const rule = await prisma.automationRule.create({ data: fields, select: { id: true } });
      savedId = rule.id;
    }
    revalidatePath("/automations");
    return { id: savedId };
  });
}

async function ownedRule(workspaceId: string, id: string) {
  const rule = await prisma.automationRule.findFirst({
    where: { id: idSchema.parse(id), client: { workspaceId } },
    select: { id: true, enabled: true },
  });
  if (!rule) throw new ApiError(404, "Automation not found.");
  return rule;
}

export async function setAutomationEnabled(id: string, enabled: boolean) {
  return toResult(async () => {
    const user = await automationUser();
    const rule = await ownedRule(user.workspaceId, id);
    const on = z.boolean().parse(enabled);
    await prisma.automationRule.update({
      where: { id: rule.id },
      data: {
        enabled: on,
        ...(!rule.enabled && on ? { activeSince: new Date(), mediaMissingSince: null } : {}),
      },
    });
    revalidatePath("/automations");
  });
}

/** A held comment: send it after all, or dismiss it. */
export async function resolveHeld(runId: string, send: boolean) {
  return toResult(async () => {
    const user = await automationUser();
    const run = await prisma.automationRun.findFirst({
      where: { id: idSchema.parse(runId), status: "HELD", rule: { client: { workspaceId: user.workspaceId } } },
      select: { id: true },
    });
    if (!run) throw new ApiError(404, "That held comment is gone.");
    if (z.boolean().parse(send)) {
      await prisma.automationRun.update({
        where: { id: run.id },
        data: { status: "QUEUED", nextAttemptAt: null },
      });
      await processRun(run.id);
    } else {
      await prisma.automationRun.update({ where: { id: run.id }, data: { status: "SKIPPED" } });
    }
    revalidatePath("/automations");
  });
}

/** AI-written other wordings of a DM, for the editor to show before saving. */
export async function writeDmVariants(text: string, count: number) {
  return toResult(async () => {
    const user = await automationUser();
    if (!aiEnabled() || !(await workspaceHasFeature(user.workspaceId, "ai"))) {
      throw new ApiError(403, "AI helpers aren't switched on.");
    }
    const clean = z.string().trim().min(1, "Write the DM first.").max(LIMITS.dmLength).parse(text);
    const n = z.number().int().min(1).max(LIMITS.dmVariants).catch(LIMITS.dmVariants).parse(count);
    return writeVariants(clean, n);
  });
}

/** Removes someone from the leads list. */
export async function deleteLead(id: string) {
  return toResult(async () => {
    const user = await automationUser();
    const { count } = await prisma.lead.deleteMany({
      where: { id: idSchema.parse(id), client: { workspaceId: user.workspaceId } },
    });
    if (!count) throw new ApiError(404, "Lead not found.");
    revalidatePath("/automations");
  });
}

export async function deleteAutomation(id: string) {
  return toResult(async () => {
    const user = await automationUser();
    const rule = await ownedRule(user.workspaceId, id);
    await prisma.automationRule.delete({ where: { id: rule.id } });
    revalidatePath("/automations");
  });
}

/** Reads the account's comments now instead of waiting for the next check. */
export async function checkCommentsNow(accountId: string) {
  return toResult(async () => {
    const user = await automationUser();
    const account = await ownedAccount(user.workspaceId, accountId);
    const result = await pollAccount(account.id);
    revalidatePath("/automations");
    if (result.error && !result.comments && !result.missing.length) {
      throw new ApiError(502, result.error);
    }
    return result;
  });
}

export interface PickableMedia {
  id: string;
  caption: string | null;
  thumbUrl: string | null;
  permalink: string | null;
  timestamp: string | null;
  type: string | null;
}

/** The account's recent Instagram posts, for picking the one a rule watches. */
export async function listAccountMedia(accountId: string) {
  return toResult(async (): Promise<PickableMedia[]> => {
    const user = await automationUser();
    const account = await ownedAccount(user.workspaceId, accountId);
    try {
      const token = await ensureFreshAccessToken(account);
      const media = await listRecentMedia(token, 24);
      return media.map((m) => ({
        id: m.id,
        caption: m.caption ?? null,
        // Videos and Reels only have a cover image as thumbnail_url.
        thumbUrl: m.thumbnail_url ?? (m.media_type === "VIDEO" ? null : m.media_url ?? null),
        permalink: m.permalink ?? null,
        timestamp: m.timestamp ?? null,
        type: m.media_product_type ?? m.media_type ?? null,
      }));
    } catch (err) {
      if (err instanceof InstagramApiError) throw new ApiError(502, err.message);
      throw err;
    }
  });
}

/**
 * An automation described in a sentence, typed or spoken: Claude fills in the
 * settings and the editor opens with them, for the person to check and save.
 */
export async function draftAutomationFromText(text: string, accountId: string) {
  return toResult(async (): Promise<AutomationPreset> => {
    const user = await automationUser();
    if (!aiEnabled() || !(await workspaceHasFeature(user.workspaceId, "ai"))) {
      throw new ApiError(403, "AI helpers aren't switched on.");
    }
    const description = z
      .string()
      .trim()
      .min(8, "Say a little more about what it should do.")
      .max(600, "Keep it to a sentence or two.")
      .parse(text);
    const account = await ownedAccount(user.workspaceId, accountId);
    const client = await prisma.client.findUnique({ where: { id: account.clientId }, select: { name: true } });
    return presetFromIdea(await draftAutomation(description, client?.name ?? account.displayName));
  });
}

/** Lead notes and human handoff use the same workspace boundary as every other action. */
export async function updateAutomationLead(id: string, input: { tags: string[]; notes: string; automationPaused: boolean }) {
  return toResult(async () => {
    const user = await automationUser();
    const data = z.object({ tags: z.array(z.string().trim().min(1).max(40)).max(20), notes: z.string().trim().max(2000), automationPaused: z.boolean() }).parse(input);
    const lead = await prisma.lead.findFirst({ where: { id: idSchema.parse(id), client: { workspaceId: user.workspaceId } }, select: { id: true, accountId: true, igsid: true } });
    if (!lead) throw new ApiError(404, "Lead not found.");
    await prisma.lead.update({ where: { id: lead.id }, data: { ...data, tags: [...new Set(data.tags)], notes: data.notes || null } });
    if (data.automationPaused) await closeContactAutomations(lead.accountId, lead.igsid);
    revalidatePath("/automations");
  });
}

/** Retry only the unsent pieces of a failed run; processRun enforces window and pause checks. */
export async function retryAutomationRun(id: string) {
  return toResult(async () => {
    const user = await automationUser();
    const run = await prisma.automationRun.findFirst({ where: { id: idSchema.parse(id), status: { in: ["FAILED", "PARTIAL"] }, rule: { client: { workspaceId: user.workspaceId } } }, select: { id: true } });
    if (!run) throw new ApiError(404, "Failed activity not found.");
    const claim = await prisma.automationRun.updateMany({ where: { id: run.id, status: { in: ["FAILED", "PARTIAL"] } }, data: { status: "QUEUED", attempts: 0, nextAttemptAt: null, dmError: null, replyError: null, lastError: null } });
    if (claim.count) await processRun(run.id);
    revalidatePath("/automations");
  });
}

export async function previewCommentRecovery(ruleId: string, mediaId: string) {
  return toResult(async () => {
    const user = await automationUser();
    const result = await recoverableComments(user.workspaceId, idSchema.parse(ruleId), idSchema.parse(mediaId));
    return result.comments.map((c) => ({ id: c.id, text: c.text, username: c.fromUsername, at: c.timestamp.toISOString() }));
  });
}
export async function confirmCommentRecovery(ruleId: string, mediaId: string, commentIds: string[]) {
  return toResult(async () => {
    const user = await automationUser();
    const result = await queueRecoveredComments(user.workspaceId, idSchema.parse(ruleId), idSchema.parse(mediaId), z.array(idSchema).min(1).max(50).parse(commentIds));
    revalidatePath("/automations");
    return result;
  });
}
