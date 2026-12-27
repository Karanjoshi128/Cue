"use server";

import { revalidatePath, revalidateTag } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { audit, FRESH_SIGN_IN_MINUTES, getPlatformAdminEmail, signedInRecently } from "@/lib/admin-guard";
import { mobileAdminPrincipal } from "@/lib/mobile/principal";
import {
  isPlatformAdminEmail,
  readViewAsCookie,
  signViewAs,
  VIEW_AS_COOKIE,
  VIEW_AS_MINUTES,
} from "@/lib/platform-admin";
import type { Plan, Prisma } from "@prisma/client";
import {
  FEATURES,
  formatBytes,
  getWorkspaceUsage,
  isEarlyFeature,
  isFeatureKey,
  isOptInFeature,
  LIMIT_LABELS,
  OPT_IN_FEATURES,
  overLimits,
  PLAN_ORDER,
  PLANS,
} from "@/lib/plans";
import { updatePlatformSettings } from "@/lib/platform-settings";
import { SITE_THEME_KEYS, siteTheme } from "@/lib/site-themes";
import { SITE_THEME_TAG } from "@/lib/site-theme-server";
import { getPlanPricesFresh, PLAN_PRICES_TAG } from "@/lib/plan-prices";
import { formatRupees, MAX_MONTHLY_PRICE, PRICING, STANDARD_PRICES, type PaidPricingPlan } from "@/lib/pricing";
import { checkoutPlanId, paymentsConfigured } from "@/lib/razorpay";
import { holdExemptedPosts } from "@/lib/approvals";
import { MAX_ATTEMPTS, rollUpPostStatus, staleProcessingWhere, STUCK_AFTER_MS } from "@/lib/publish";
import { settingsFromConfig } from "@/lib/storage";
import { OWN_STORAGE_ENABLED } from "@/lib/own-storage";
import { DELETE_AFTER_DAYS, hasPlatformAdminMember, purgeWorkspace, SCHEDULED_REASON } from "@/lib/workspace-deletion";
import { removedVideoProblem } from "@/lib/media-retention";
import { testStorage, type StorageTestResult } from "@/lib/storage-config";
import { log } from "@/lib/log";

// Write side of the platform admin panel. Every action re-checks that the
// caller is a platform admin (a "use server" export is callable by anyone),
// validates its input, returns failures as values so the message survives a
// production build, and records itself in the audit log.

export type AdminResult = { ok: true; message?: string } | { ok: false; error: string };

const NOT_ALLOWED: AdminResult = { ok: false, error: "Not found." };
const id = z.string().min(1).max(100);
const optionalReason = z.string().trim().max(500).optional();
const requiredReason = z
  .string()
  .trim()
  .min(3, "Add a short reason; it goes in the audit log.")
  .max(500);

function fail(e: unknown): AdminResult {
  if (e instanceof z.ZodError) return { ok: false, error: e.issues[0]?.message ?? "Invalid input." };
  if (mobileAdminPrincipal.getStore()) {
    log.error("admin", "mobile action failed");
    return { ok: false, error: "Something went wrong. Try again." };
  }
  log.error("admin", "action failed", { err: e });
  return { ok: false, error: e instanceof Error ? e.message : "Something went wrong." };
}

function done(message?: string): AdminResult {
  revalidatePath("/admin", "layout");
  return { ok: true, message };
}

// ---------------------------------------------------------------------------
// Workspaces
// ---------------------------------------------------------------------------

export async function suspendWorkspace(workspaceId: string, reason: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const why = requiredReason.parse(reason);
    const wsId = id.parse(workspaceId);
    const { count } = await prisma.workspace.updateMany({
      where: { id: wsId, deleteAt: null },
      data: { suspendedAt: new Date(), suspendedReason: why },
    });
    if (count === 0) return { ok: false, error: "It's scheduled for deletion, so it's suspended already." };
    const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: wsId }, select: { id: true, name: true } });
    await audit({ actor, action: "workspace.suspend", targetType: "workspace", targetId: ws.id, workspaceId: ws.id, reason: why });
    return done(`${ws.name} is suspended.`);
  } catch (e) {
    return fail(e);
  }
}

export async function unsuspendWorkspace(workspaceId: string, reason?: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const wsId = id.parse(workspaceId);
    // A workspace waiting to be deleted stays suspended until it's restored.
    const { count } = await prisma.workspace.updateMany({
      where: { id: wsId, deleteAt: null },
      data: { suspendedAt: null, suspendedReason: null },
    });
    if (count === 0) return { ok: false, error: "It's scheduled for deletion. Restore it instead." };
    const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: wsId }, select: { id: true, name: true } });
    await audit({ actor, action: "workspace.unsuspend", targetType: "workspace", targetId: ws.id, workspaceId: ws.id, reason: optionalReason.parse(reason) });
    return done(`${ws.name} is active again.`);
  } catch (e) {
    return fail(e);
  }
}

/**
 * Moves a workspace (and so everyone in it) to another tier. Nothing already
 * in the workspace is removed: past a lower plan's limits, adding more is
 * refused until usage comes down, and the message says which limits.
 */
export async function setWorkspacePlan(workspaceId: string, plan: string, reason?: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const next = z.enum(PLAN_ORDER as [Plan, ...Plan[]]).parse(plan);
    const why = optionalReason.parse(reason);
    const before = await prisma.workspace.findUniqueOrThrow({
      where: { id: id.parse(workspaceId) },
      select: { id: true, name: true, plan: true },
    });
    if (before.plan === next) return done(`${before.name} is already on ${PLANS[next].label}.`);
    // The change and its audit row commit together. The update is conditional
    // on the plan read above, so two admins changing it at once can't both
    // log a change from the same plan.
    const changed = await prisma.$transaction(async (tx) => {
      const { count } = await tx.workspace.updateMany({
        where: { id: before.id, plan: before.plan },
        data: { plan: next },
      });
      if (count === 0) return false;
      await audit({ actor, action: "workspace.plan", targetType: "workspace", targetId: before.id, workspaceId: before.id, reason: why, details: { from: before.plan, to: next } }, tx);
      return true;
    });
    if (!changed) return { ok: false, error: "The plan changed meanwhile. Reload and try again." };

    const over = overLimits(next, await getWorkspaceUsage(before.id));
    const moved = `${before.name} is on ${PLANS[next].label}.`;
    if (!over.length) return done(moved);
    const list = over
      .map((o) => {
        const fmt = (n: number) => (o.key === "storageBytes" ? formatBytes(n) : String(n));
        return `${LIMIT_LABELS[o.key]} ${fmt(o.used)} of ${fmt(o.limit)}`;
      })
      .join(", ");
    return done(`${moved} Already over: ${list}. Nothing is removed; adding more is refused.`);
  } catch (e) {
    return fail(e);
  }
}

export async function setWorkspaceFeature(
  workspaceId: string,
  feature: string,
  enabled: boolean,
  reason?: string,
): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    if (!isFeatureKey(feature)) return { ok: false, error: "Unknown feature." };
    if (feature === "custom_storage" && !OWN_STORAGE_ENABLED) {
      return { ok: false, error: "Own storage isn't offered to anyone at the moment." };
    }
    const on = z.boolean().parse(enabled);
    const ws = await prisma.workspace.findUniqueOrThrow({
      where: { id: id.parse(workspaceId) },
      select: { id: true, name: true, disabledFeatures: true },
    });
    const disabled = new Set(ws.disabledFeatures);
    if (on) disabled.delete(feature);
    else disabled.add(feature);
    await prisma.workspace.update({ where: { id: ws.id }, data: { disabledFeatures: [...disabled] } });
    await audit({ actor, action: on ? "workspace.feature_on" : "workspace.feature_off", targetType: "workspace", targetId: ws.id, workspaceId: ws.id, reason: optionalReason.parse(reason), details: { feature } });
    return done(`${FEATURES[feature].label} is ${on ? "on" : "off"} for ${ws.name}.`);
  } catch (e) {
    return fail(e);
  }
}

/**
 * Unlocks a feature that's still waiting on Meta or Google (EARLY_FEATURES)
 * for one workspace, ahead of its launch, or locks it again. The workspace's
 * own Features switch still applies on top.
 */
export async function setEarlyFeature(
  workspaceId: string,
  feature: string,
  unlocked: boolean,
): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    if (!isEarlyFeature(feature)) return { ok: false, error: "Unknown feature." };
    const on = z.boolean().parse(unlocked);
    const ws = await prisma.workspace.findUniqueOrThrow({
      where: { id: id.parse(workspaceId) },
      select: { id: true, name: true, earlyFeatures: true },
    });
    const early = new Set(ws.earlyFeatures);
    if (on) early.add(feature);
    else early.delete(feature);
    await prisma.workspace.update({ where: { id: ws.id }, data: { earlyFeatures: [...early] } });
    await audit({ actor, action: on ? "workspace.early_on" : "workspace.early_off", targetType: "workspace", targetId: ws.id, workspaceId: ws.id, details: { feature } });
    // The legal pages describe a feature once any workspace can use it.
    revalidatePath("/privacy");
    revalidatePath("/data-deletion");
    return done(`${FEATURES[feature].label} ${on ? "unlocked for" : "locked again for"} ${ws.name}.`);
  } catch (e) {
    return fail(e);
  }
}

export async function setOptInFeature(
  workspaceId: string,
  feature: string,
  enabled: boolean,
): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const key = z.string().parse(feature);
    if (!isOptInFeature(key)) return { ok: false, error: "Unknown feature." };
    const on = z.boolean().parse(enabled);
    const ws = await prisma.workspace.findUniqueOrThrow({
      where: { id: id.parse(workspaceId) },
      select: { id: true, name: true, earlyFeatures: true },
    });
    const features = new Set(ws.earlyFeatures);
    if (on) features.add(key);
    else features.delete(key);
    await prisma.workspace.update({ where: { id: ws.id }, data: { earlyFeatures: [...features] } });
    await audit({ actor, action: on ? "workspace.feature_on" : "workspace.feature_off", targetType: "workspace", targetId: ws.id, workspaceId: ws.id, details: { feature } });
    return done(`${OPT_IN_FEATURES[key].label} is ${on ? "on" : "off"} for ${ws.name}.`);
  } catch (e) {
    return fail(e);
  }
}

const dateLabel = (d: Date) =>
  d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/**
 * "Delete" on a workspace. Like GitHub or Google Workspace, it isn't deleted
 * at once: it's suspended (members locked out, API refused, nothing
 * publishes) and deleted for good DELETE_AFTER_DAYS later by the hourly
 * clean-up, so a mistake can be undone with Restore. The admin must type its
 * exact name.
 */
export async function scheduleWorkspaceDeletion(workspaceId: string, confirmName: string, reason: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const why = requiredReason.parse(reason);
    const ws = await prisma.workspace.findUniqueOrThrow({
      where: { id: id.parse(workspaceId) },
      select: { id: true, name: true, suspendedAt: true, suspendedReason: true, deleteAt: true },
    });
    if (z.string().parse(confirmName).trim() !== ws.name) {
      return { ok: false, error: "Type the workspace's name exactly to confirm." };
    }
    if (ws.deleteAt) return { ok: false, error: `It's already scheduled for deletion on ${dateLabel(ws.deleteAt)}.` };
    if (await hasPlatformAdminMember(ws.id)) {
      return { ok: false, error: "A platform admin belongs to this workspace. Remove them from it first." };
    }
    const now = new Date();
    const deleteAt = new Date(now.getTime() + DELETE_AFTER_DAYS * 86_400_000);
    const scheduled = await prisma.$transaction(async (tx) => {
      const { count } = await tx.workspace.updateMany({
        where: { id: ws.id, deleteAt: null },
        data: { deleteAt, suspendedAt: ws.suspendedAt ?? now, suspendedReason: SCHEDULED_REASON },
      });
      if (count === 0) return false;
      // What Restore puts back: whether it was suspended before, and why.
      await audit({
        actor,
        action: "workspace.delete_scheduled",
        targetType: "workspace",
        targetId: ws.id,
        workspaceId: ws.id,
        reason: why,
        details: { name: ws.name, deleteAt: deleteAt.toISOString(), wasSuspended: !!ws.suspendedAt, previousReason: ws.suspendedReason },
      }, tx);
      return true;
    });
    if (!scheduled) return { ok: false, error: "Someone scheduled it meanwhile. Reload the page." };
    return done(`${ws.name} will be deleted on ${dateLabel(deleteAt)}. Until then it's suspended and can be restored.`);
  } catch (e) {
    return fail(e);
  }
}

/** Undoes a scheduled deletion, putting the workspace back as it was. */
export async function restoreWorkspace(workspaceId: string, reason?: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const why = optionalReason.parse(reason);
    const ws = await prisma.workspace.findUniqueOrThrow({
      where: { id: id.parse(workspaceId) },
      select: { id: true, name: true, deleteAt: true },
    });
    if (!ws.deleteAt) return { ok: false, error: "It isn't scheduled for deletion." };
    const scheduledEntry = await prisma.adminAuditLog.findFirst({
      where: { workspaceId: ws.id, action: "workspace.delete_scheduled" },
      orderBy: { createdAt: "desc" },
      select: { details: true },
    });
    const d = (scheduledEntry?.details ?? {}) as Record<string, unknown>;
    const wasSuspended = d.wasSuspended === true;
    const previousReason = typeof d.previousReason === "string" ? d.previousReason : null;
    const restored = await prisma.$transaction(async (tx) => {
      const { count } = await tx.workspace.updateMany({
        where: { id: ws.id, deleteAt: { not: null } },
        data: wasSuspended
          ? { deleteAt: null, suspendedReason: previousReason }
          : { deleteAt: null, suspendedAt: null, suspendedReason: null },
      });
      if (count === 0) return false;
      await audit({ actor, action: "workspace.restore", targetType: "workspace", targetId: ws.id, workspaceId: ws.id, reason: why, details: { stillSuspended: wasSuspended } }, tx);
      return true;
    });
    if (!restored) return { ok: false, error: "It was restored or deleted meanwhile. Reload the page." };
    return done(wasSuspended ? `${ws.name} is restored. It stays suspended, as it was before.` : `${ws.name} is restored and active again.`);
  } catch (e) {
    return fail(e);
  }
}

/**
 * Deletes a workspace that's waiting to be deleted for good, right away
 * (someone asked for their data gone now). Needs a sign-in in the last
 * FRESH_SIGN_IN_MINUTES as well as the typed name.
 */
export async function deleteWorkspaceNow(workspaceId: string, confirmName: string, reason: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const why = requiredReason.parse(reason);
    const ws = await prisma.workspace.findUniqueOrThrow({
      where: { id: id.parse(workspaceId) },
      select: { id: true, name: true, deleteAt: true },
    });
    if (!ws.deleteAt) {
      return { ok: false, error: "Delete it first. Only a workspace already waiting to be deleted can be deleted at once." };
    }
    if (z.string().parse(confirmName).trim() !== ws.name) {
      return { ok: false, error: "Type the workspace's name exactly to confirm." };
    }
    if (!(await signedInRecently())) {
      return { ok: false, error: `Sign in again first: this needs a sign-in in the last ${FRESH_SIGN_IN_MINUTES} minutes.` };
    }
    if (await hasPlatformAdminMember(ws.id)) {
      return { ok: false, error: "A platform admin belongs to this workspace. Remove them from it first." };
    }
    const result = await purgeWorkspace(ws.id);
    await audit({
      actor,
      action: "workspace.delete",
      targetType: "workspace",
      targetId: ws.id,
      workspaceId: ws.id,
      reason: why,
      details: { ...result, scheduledFor: ws.deleteAt.toISOString() },
    });
    revalidatePath("/admin", "layout");
  } catch (e) {
    return fail(e);
  }
  redirect("/admin/workspaces?deleted=1");
}

/**
 * An internal note on a workspace ("trial extended on WhatsApp"). Stored as an
 * audit entry, so notes are append-only and carry their author and time.
 */
export async function addWorkspaceNote(workspaceId: string, text: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const note = z.string().trim().min(2, "Write the note first.").max(2000, "Keep notes under 2,000 characters.").parse(text);
    const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: id.parse(workspaceId) }, select: { id: true } });
    await audit({ actor, action: "workspace.note", targetType: "workspace", targetId: ws.id, workspaceId: ws.id, details: { note } });
    return done("Note added.");
  } catch (e) {
    return fail(e);
  }
}

export interface AdminSearchHit {
  kind: "workspace" | "user" | "account" | "apiKey" | "post";
  id: string;
  title: string;
  subtitle: string;
  href: string;
}

/**
 * The admin search palette (Ctrl+K): workspaces, people, connected accounts,
 * API keys, and posts by exact ID. Read-only; tokens never leave the server.
 */
export async function adminSearch(query: string): Promise<AdminSearchHit[]> {
  const actor = await getPlatformAdminEmail();
  if (!actor) return [];
  const parsed = z.string().trim().max(200).safeParse(query);
  if (!parsed.success || parsed.data.length < 2) return [];
  const q = parsed.data;
  const lower = q.toLowerCase();
  const ws = (w: { id: string; name: string }) => `/admin/workspaces/${w.id}`;
  const [workspaces, users, accounts, keys, posts] = await Promise.all([
    prisma.workspace.findMany({
      where: { OR: [{ name: { contains: q, mode: "insensitive" } }, { id: q }] },
      orderBy: { createdAt: "desc" },
      take: 6,
      select: { id: true, name: true, plan: true, suspendedAt: true },
    }),
    prisma.user.findMany({
      where: { OR: [{ email: { contains: lower } }, { name: { contains: q, mode: "insensitive" } }, { id: q }] },
      orderBy: { createdAt: "desc" },
      take: 6,
      select: { id: true, email: true, name: true, bannedAt: true, workspace: { select: { id: true, name: true } } },
    }),
    prisma.socialAccount.findMany({
      where: { OR: [{ displayName: { contains: q, mode: "insensitive" } }, { id: q }, { externalId: q }] },
      take: 5,
      select: {
        id: true,
        platform: true,
        displayName: true,
        client: { select: { name: true, workspace: { select: { id: true, name: true } } } },
      },
    }),
    prisma.apiKey.findMany({
      where: { OR: [{ prefix: { startsWith: q } }, { name: { contains: q, mode: "insensitive" } }, { id: q }] },
      take: 4,
      select: { id: true, name: true, prefix: true, revokedAt: true, workspace: { select: { id: true, name: true } } },
    }),
    // Posts only by exact ID (of the post or of one of its per-account targets).
    prisma.post.findMany({
      where: { OR: [{ id: q }, { targets: { some: { id: q } } }] },
      take: 2,
      select: { id: true, body: true, title: true, client: { select: { name: true, workspace: { select: { id: true, name: true } } } } },
    }),
  ]);
  const platform = { LINKEDIN: "LinkedIn", INSTAGRAM: "Instagram", YOUTUBE: "YouTube" } as const;
  return [
    ...workspaces.map((w) => ({
      kind: "workspace" as const,
      id: w.id,
      title: w.name,
      subtitle: `${PLANS[w.plan].label} plan${w.suspendedAt ? " · suspended" : ""}`,
      href: ws(w),
    })),
    ...users.map((u) => ({
      kind: "user" as const,
      id: u.id,
      title: u.name ? `${u.name} (${u.email})` : u.email,
      subtitle: `${u.workspace.name}${u.bannedAt ? " · banned" : ""}`,
      href: ws(u.workspace),
    })),
    ...accounts.map((a) => ({
      kind: "account" as const,
      id: a.id,
      title: a.displayName,
      subtitle: `${platform[a.platform]} · ${a.client.name} · ${a.client.workspace.name}`,
      href: ws(a.client.workspace),
    })),
    ...keys.map((k) => ({
      kind: "apiKey" as const,
      id: k.id,
      title: `${k.name} (${k.prefix}…)`,
      subtitle: `${k.workspace.name}${k.revokedAt ? " · revoked" : ""}`,
      href: ws(k.workspace),
    })),
    ...posts.map((p) => ({
      kind: "post" as const,
      id: p.id,
      title: (p.title || p.body).replace(/\s+/g, " ").slice(0, 80),
      subtitle: `${p.client.name} · ${p.client.workspace.name}`,
      href: ws(p.client.workspace),
    })),
  ];
}

// ---------------------------------------------------------------------------
// View as (read-only)
// ---------------------------------------------------------------------------

export async function startViewAs(workspaceId: string, reason?: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const ws = await prisma.workspace.findUniqueOrThrow({
      where: { id: id.parse(workspaceId) },
      select: { id: true, _count: { select: { memberships: true } } },
    });
    if (ws._count.memberships === 0) return { ok: false, error: "This workspace has no members to view as." };
    const expiresAt = Date.now() + VIEW_AS_MINUTES * 60_000;
    (await cookies()).set(VIEW_AS_COOKIE, signViewAs({ workspaceId: ws.id, adminEmail: actor, expiresAt }), {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: VIEW_AS_MINUTES * 60,
    });
    await audit({ actor, action: "workspace.view_as_start", targetType: "workspace", targetId: ws.id, workspaceId: ws.id, reason: optionalReason.parse(reason) });
  } catch (e) {
    return fail(e);
  }
  redirect("/dashboard");
}

/** Ends a read-only view. A form action, so it always navigates away. */
export async function stopViewAs(): Promise<void> {
  const actor = await getPlatformAdminEmail();
  if (!actor) redirect("/");
  const token = await readViewAsCookie();
  (await cookies()).delete(VIEW_AS_COOKIE);
  if (token) {
    await audit({ actor, action: "workspace.view_as_stop", targetType: "workspace", targetId: token.workspaceId, workspaceId: token.workspaceId });
  }
  redirect(token ? `/admin/workspaces/${token.workspaceId}` : "/admin");
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

async function userForAction(userId: string) {
  return prisma.user.findUniqueOrThrow({
    where: { id: id.parse(userId) },
    select: {
      id: true,
      email: true,
      role: true,
      workspaceId: true,
      _count: { select: { posts: true, comments: true } },
    },
  });
}

export async function banUser(userId: string, reason: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const why = requiredReason.parse(reason);
    const u = await userForAction(userId);
    if (isPlatformAdminEmail(u.email)) return { ok: false, error: "Platform admins can't be banned." };
    await prisma.user.update({ where: { id: u.id }, data: { bannedAt: new Date(), bannedReason: why } });
    await audit({ actor, action: "user.ban", targetType: "user", targetId: u.id, workspaceId: u.workspaceId, reason: why, details: { email: u.email } });
    return done(`${u.email} is banned.`);
  } catch (e) {
    return fail(e);
  }
}

export async function unbanUser(userId: string, reason?: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const u = await userForAction(userId);
    await prisma.user.update({ where: { id: u.id }, data: { bannedAt: null, bannedReason: null } });
    await audit({ actor, action: "user.unban", targetType: "user", targetId: u.id, workspaceId: u.workspaceId, reason: optionalReason.parse(reason), details: { email: u.email } });
    return done(`${u.email} can sign in again.`);
  } catch (e) {
    return fail(e);
  }
}

async function otherAdmins(workspaceId: string, exceptId: string) {
  return prisma.membership.count({
    where: { workspaceId, role: "ADMIN", userId: { not: exceptId } },
  });
}

/**
 * Changes someone's role in one workspace (by default their active one). The
 * role lives on the membership; User.role mirrors only the active workspace,
 * so it changes too only when that's the one being edited.
 */
/**
 * The per-person exemption from the YouTube rule: their API key and AI
 * connector can schedule YouTube posts without approval and see YouTube data.
 * For trusted internal accounts only; every change is audited.
 */
export async function setYoutubeRuleExempt(userId: string, exempt: boolean): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const on = z.boolean().parse(exempt);
    const u = await userForAction(userId);
    await prisma.user.update({ where: { id: u.id }, data: { youtubeRuleExempt: on } });
    // The rule also covers what they already have waiting.
    const held = on ? 0 : await holdExemptedPosts(u.id);
    await audit({
      actor,
      action: on ? "user.youtube_rule_off" : "user.youtube_rule_on",
      targetType: "user",
      targetId: u.id,
      workspaceId: u.workspaceId,
      details: { email: u.email, ...(held > 0 && { postsSentForApproval: held }) },
    });
    if (on) return done(`${u.email} now skips the YouTube rule.`);
    const sent = held > 0 ? ` ${held} waiting ${held === 1 ? "post now needs" : "posts now need"} approval in the Queue.` : "";
    return done(`${u.email} follows the YouTube rule again.${sent}`);
  } catch (e) {
    return fail(e);
  }
}

export async function setUserRole(
  userId: string,
  role: string,
  workspaceId?: string | null,
  reason?: string,
): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const next = z.enum(["ADMIN", "MANAGER"]).parse(role);
    const u = await userForAction(userId);
    const wsId = workspaceId ? id.parse(workspaceId) : u.workspaceId;
    const membership = await prisma.membership.findUnique({
      where: { userId_workspaceId: { userId: u.id, workspaceId: wsId } },
      select: { role: true, workspace: { select: { name: true } } },
    });
    if (!membership) return { ok: false, error: `${u.email} isn't a member of that workspace.` };
    if (membership.role === next) return done();
    if (membership.role === "ADMIN" && (await otherAdmins(wsId, u.id)) === 0) {
      return { ok: false, error: "This is the workspace's only admin. Make someone else admin first." };
    }
    await prisma.$transaction([
      prisma.membership.update({
        where: { userId_workspaceId: { userId: u.id, workspaceId: wsId } },
        data: { role: next },
      }),
      ...(wsId === u.workspaceId ? [prisma.user.update({ where: { id: u.id }, data: { role: next } })] : []),
    ]);
    await audit({ actor, action: "user.role", targetType: "user", targetId: u.id, workspaceId: wsId, reason: optionalReason.parse(reason), details: { email: u.email, from: membership.role, to: next } });
    return done(`${u.email} is now ${next === "ADMIN" ? "an admin" : "a manager"} in ${membership.workspace.name}.`);
  } catch (e) {
    return fail(e);
  }
}

export async function removeUser(userId: string, reason: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const why = requiredReason.parse(reason);
    const u = await userForAction(userId);
    if (isPlatformAdminEmail(u.email)) return { ok: false, error: "Platform admins can't be removed here." };
    if (u.role === "ADMIN" && (await otherAdmins(u.workspaceId, u.id)) === 0) {
      return { ok: false, error: "This is the workspace's only admin. Make someone else admin first, or delete the workspace." };
    }
    const workspaces = await prisma.membership.count({ where: { userId: u.id } });
    if (workspaces > 1) {
      return {
        ok: false,
        error: `${u.email} also belongs to ${workspaces - 1} other workspace(s). Removing the account would take them out of all of them; a workspace admin can remove them from one in Team settings, or ban them instead.`,
      };
    }
    if (u._count.posts > 0 || u._count.comments > 0) {
      return {
        ok: false,
        error: `${u.email} wrote ${u._count.posts} post(s) and ${u._count.comments} comment(s), which would be lost. Ban them instead.`,
      };
    }
    await prisma.user.delete({ where: { id: u.id } });
    await audit({ actor, action: "user.remove", targetType: "user", targetId: u.id, workspaceId: u.workspaceId, reason: why, details: { email: u.email } });
    return done(`${u.email} was removed.`);
  } catch (e) {
    return fail(e);
  }
}

// ---------------------------------------------------------------------------
// Posts and publishing
// ---------------------------------------------------------------------------

const TARGET_SELECT = {
  id: true,
  status: true,
  platform: true,
  postId: true,
  post: { select: { status: true, approval: true, client: { select: { workspaceId: true } } } },
} satisfies Prisma.PostTargetSelect;
type ActionTarget = Prisma.PostTargetGetPayload<{ select: typeof TARGET_SELECT }>;
type Step = { ok: true } | { ok: false; error: string };

async function targetForAction(targetId: string) {
  return prisma.postTarget.findUniqueOrThrow({ where: { id: id.parse(targetId) }, select: TARGET_SELECT });
}

// One step per action, shared by the row buttons and the bulk bar. Each
// checks the target's state and audits itself; `bulk` marks entries done
// from a selection.

async function retryStep(actor: string, t: ActionTarget, why?: string, bulk?: boolean): Promise<Step> {
  if (t.status !== "FAILED") return { ok: false, error: "Only failed posts can be retried." };
  if (t.post.approval !== "APPROVED") {
    return {
      ok: false,
      error: t.post.status === "PARTIAL"
        ? "This post isn't approved any more, and part of it is out. The workspace can duplicate it in the calendar for the other accounts."
        : "This post is waiting for approval in its workspace.",
    };
  }
  const gone = await removedVideoProblem(t.postId);
  if (gone) return { ok: false, error: gone };
  // Conditional on status, so two admins retrying at once don't both count.
  const ok = await prisma.$transaction(async (tx) => {
    const res = await tx.postTarget.updateMany({ where: { id: t.id, status: "FAILED" }, data: { status: "SCHEDULED", attempts: 0, error: null } });
    if (res.count === 0) return false;
    await tx.post.update({ where: { id: t.postId }, data: { status: "PUBLISHING" } });
    return true;
  });
  if (!ok) return { ok: false, error: "It was retried meanwhile." };
  await audit({ actor, action: "target.retry", targetType: "target", targetId: t.id, workspaceId: t.post.client.workspaceId, reason: why, details: { postId: t.postId, platform: t.platform, ...(bulk ? { bulk: true } : {}) } });
  return { ok: true };
}

async function cancelStep(actor: string, t: ActionTarget, why: string, bulk?: boolean): Promise<Step> {
  if (t.status !== "SCHEDULED") return { ok: false, error: "Only posts still waiting to go out can be cancelled." };
  // Conditional on status, so a publisher run that claimed it in the
  // meantime wins and nothing is half-cancelled.
  const res = await prisma.postTarget.updateMany({
    where: { id: t.id, status: "SCHEDULED" },
    data: { status: "FAILED", attempts: MAX_ATTEMPTS, error: `Cancelled by Cue support: ${why}` },
  });
  if (res.count === 0) return { ok: false, error: "It started publishing just now, so it couldn't be cancelled." };
  // Only settle the post once nothing else is waiting: a post with other
  // accounts still to go keeps its status (and stays editable if future).
  const pending = await prisma.postTarget.count({
    where: { postId: t.postId, status: { in: ["SCHEDULED", "PROCESSING"] } },
  });
  if (pending === 0) await rollUpPostStatus(t.postId);
  await audit({ actor, action: "target.cancel", targetType: "target", targetId: t.id, workspaceId: t.post.client.workspaceId, reason: why, details: { postId: t.postId, platform: t.platform, ...(bulk ? { bulk: true } : {}) } });
  return { ok: true };
}

async function releaseStep(actor: string, t: ActionTarget, why?: string, bulk?: boolean): Promise<Step> {
  if (t.status !== "PROCESSING") return { ok: false, error: "It isn't stuck any more." };
  // Releasing one a live run still holds would publish it twice.
  const res = await prisma.postTarget.updateMany({
    where: { id: t.id, ...staleProcessingWhere(new Date(), STUCK_AFTER_MS) },
    // With new tries: after its last one the publisher would never look at it again.
    data: { status: "SCHEDULED", attempts: 0, error: "Released by Cue support after a publish attempt stalled." },
  });
  if (res.count === 0) {
    return { ok: false, error: "A publisher run picked it up under 10 minutes ago and may still be uploading. Try again later." };
  }
  await rollUpPostStatus(t.postId);
  await audit({ actor, action: "target.release", targetType: "target", targetId: t.id, workspaceId: t.post.client.workspaceId, reason: why, details: { postId: t.postId, platform: t.platform, ...(bulk ? { bulk: true } : {}) } });
  return { ok: true };
}

/** Puts a failed target back in the queue for the publisher's next run. */
export async function retryTarget(targetId: string, reason?: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const r = await retryStep(actor, await targetForAction(targetId), optionalReason.parse(reason));
    return r.ok ? done("Queued. The publisher picks it up within 5 minutes.") : r;
  } catch (e) {
    return fail(e);
  }
}

/** Stops a scheduled target from going out. */
export async function cancelTarget(targetId: string, reason: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const why = requiredReason.parse(reason);
    const r = await cancelStep(actor, await targetForAction(targetId), why);
    return r.ok ? done("Cancelled.") : r;
  } catch (e) {
    return fail(e);
  }
}

/** Hands a target stuck mid-publish back to the queue. */
export async function releaseStuckTarget(targetId: string, reason?: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const t = await targetForAction(targetId);
    const r = await releaseStep(actor, t, optionalReason.parse(reason));
    if (!r.ok) return r;
    return done(t.post.approval === "APPROVED"
      ? "Released. The publisher retries it within 5 minutes."
      : "Released. The publisher doesn't send it, because the post isn't approved any more.");
  } catch (e) {
    return fail(e);
  }
}

const BULK_MAX = 100;

/**
 * Retry, cancel or release a selection of targets at once (after an outage,
 * say). Each is checked and audited on its own; ones that can't be done are
 * skipped and counted, not fatal.
 */
export async function bulkTargetAction(action: string, targetIds: string[], reason?: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const kind = z.enum(["retry", "cancel", "release"]).parse(action);
    const ids = [...new Set(
      z.array(id).min(1, "Select at least one post.").max(BULK_MAX, `Select at most ${BULK_MAX} at a time.`).parse(targetIds),
    )];
    const why = kind === "cancel" ? requiredReason.parse(reason) : optionalReason.parse(reason);
    const rows = await prisma.postTarget.findMany({ where: { id: { in: ids } }, select: TARGET_SELECT });
    let doneCount = 0;
    const skipped = new Map<string, number>();
    const skip = (error: string, n = 1) => skipped.set(error, (skipped.get(error) ?? 0) + n);
    if (rows.length < ids.length) skip("It no longer exists.", ids.length - rows.length);
    for (const t of rows) {
      try {
        const r =
          kind === "retry" ? await retryStep(actor, t, why, true)
          : kind === "cancel" ? await cancelStep(actor, t, why as string, true)
          : await releaseStep(actor, t, why, true);
        if (r.ok) doneCount++;
        else skip(r.error);
      } catch (e) {
        log.error("admin", "bulk step failed", { targetId: t.id, err: e });
        skip(e instanceof Error ? e.message : "Something went wrong.");
      }
    }
    const verb = { retry: "Retried", cancel: "Cancelled", release: "Released" }[kind];
    const skippedTotal = ids.length - doneCount;
    // The most common reason a row was skipped, so the admin knows why.
    const topReason = [...skipped.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
    if (doneCount === 0) {
      return { ok: false, error: `None of the ${ids.length} could be ${verb.toLowerCase()}. ${topReason}`.trim() };
    }
    // Only "release" gets as far with a post that isn't approved any more.
    const unapproved = kind === "release" && rows.some((t) => t.post.approval !== "APPROVED");
    const after = kind === "cancel" ? "" : ` The publisher picks them up within 5 minutes${unapproved ? ", except what isn't approved any more" : ""}.`;
    const skipNote = skippedTotal ? ` ${skippedTotal} skipped: ${topReason}` : "";
    return done(`${verb} ${doneCount} of ${ids.length}.${skipNote}${after}`);
  } catch (e) {
    return fail(e);
  }
}

// ---------------------------------------------------------------------------
// API keys and storage
// ---------------------------------------------------------------------------

export async function adminRevokeApiKey(keyId: string, reason?: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const key = await prisma.apiKey.findUniqueOrThrow({
      where: { id: id.parse(keyId) },
      select: { id: true, name: true, prefix: true, workspaceId: true, revokedAt: true },
    });
    if (key.revokedAt) return done();
    await prisma.apiKey.update({ where: { id: key.id }, data: { revokedAt: new Date() } });
    await audit({ actor, action: "apiKey.revoke", targetType: "apiKey", targetId: key.id, workspaceId: key.workspaceId, reason: optionalReason.parse(reason), details: { name: key.name, prefix: key.prefix } });
    return done(`Revoked "${key.name}".`);
  } catch (e) {
    return fail(e);
  }
}

export async function adminRetestStorage(
  workspaceId: string,
): Promise<StorageTestResult | { ok: false; checks: []; error: string }> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return { ok: false, checks: [], error: "Not found." };
    const cfg = await prisma.storageConfig.findUniqueOrThrow({ where: { workspaceId: id.parse(workspaceId) } });
    const result = await testStorage(settingsFromConfig(cfg));
    // The browser part of the test is for the workspace's own admins.
    delete result.browserTest;
    if (result.ok) {
      await prisma.storageConfig.update({ where: { id: cfg.id }, data: { verifiedAt: new Date() } });
    }
    await audit({ actor, action: "storage.retest", targetType: "storage", targetId: cfg.id, workspaceId: cfg.workspaceId, details: { ok: result.ok } });
    revalidatePath("/admin", "layout");
    return result;
  } catch (e) {
    log.error("admin", "storage retest failed", { err: e });
    return { ok: false, checks: [], error: "Couldn't run the test. Try again." };
  }
}

/** Sends a workspace's uploads back to Cue's storage. */
export async function adminRemoveStorage(workspaceId: string, reason: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const why = requiredReason.parse(reason);
    const cfg = await prisma.storageConfig.findUniqueOrThrow({
      where: { workspaceId: id.parse(workspaceId) },
      select: { id: true, provider: true, bucket: true },
    });
    await prisma.storageConfig.delete({ where: { id: cfg.id } });
    await audit({ actor, action: "storage.remove", targetType: "storage", targetId: cfg.id, workspaceId, reason: why, details: { provider: cfg.provider, bucket: cfg.bucket } });
    return done("Disconnected. New uploads go to Cue's storage.");
  } catch (e) {
    return fail(e);
  }
}

// ---------------------------------------------------------------------------
// Platform
// ---------------------------------------------------------------------------

export async function setPublishingPaused(paused: boolean, reason?: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const why = paused ? requiredReason.parse(reason) : optionalReason.parse(reason);
    await updatePlatformSettings({ publishingPaused: paused, pausedReason: paused ? why : null, updatedBy: actor });
    await audit({ actor, action: paused ? "platform.pause" : "platform.resume", targetType: "platform", reason: why });
    return done(paused ? "Publishing is paused everywhere." : "Publishing resumed. Overdue posts go out on the next run.");
  } catch (e) {
    return fail(e);
  }
}

export async function setAnnouncement(text: string, tone: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const message = z.string().trim().min(3, "Write the message first.").max(280).parse(text);
    const t = z.enum(["info", "warning"]).parse(tone);
    await updatePlatformSettings({ announcement: message, announcementTone: t, announcementAt: new Date(), updatedBy: actor });
    await audit({ actor, action: "platform.announce", targetType: "platform", details: { message, tone: t } });
    return done("The banner is live for everyone.");
  } catch (e) {
    return fail(e);
  }
}

export async function clearAnnouncement(): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    await updatePlatformSettings({ announcement: null, announcementAt: null, updatedBy: actor });
    await audit({ actor, action: "platform.announce_clear", targetType: "platform" });
    return done("Banner removed.");
  } catch (e) {
    return fail(e);
  }
}

export async function setSiteTheme(key: string): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const theme = z.enum(SITE_THEME_KEYS).parse(key);
    await updatePlatformSettings({ siteTheme: theme, updatedBy: actor });
    await audit({ actor, action: "platform.theme", targetType: "platform", details: { theme } });
    // Expire the cached theme now, then re-render every page (the static
    // marketing pages included) so nobody waits for the backstop.
    revalidateTag(SITE_THEME_TAG, { expire: 0 });
    revalidatePath("/", "layout");
    const name = siteTheme(theme).name;
    return done(theme === "default" ? "Back to the everyday look." : `The ${name} theme is live on every page.`);
  } catch (e) {
    return fail(e);
  }
}

// ---------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------

const monthlyPrice = z
  .number({ message: "Enter a price in whole rupees." })
  .int("Enter a price in whole rupees.")
  .min(1, "The lowest price is ₹1.")
  .max(MAX_MONTHLY_PRICE, `The highest price is ${formatRupees(MAX_MONTHLY_PRICE)}.`);

/**
 * Sets the monthly price of Pro and Agency (the annual price follows). The
 * Razorpay plans for a new price are made first, so a Razorpay problem changes
 * nothing. New checkouts pay the new price; existing subscriptions keep theirs.
 */
export async function setPlanPrices(input: { PRO: number; AGENCY: number }): Promise<AdminResult> {
  try {
    const actor = await getPlatformAdminEmail();
    if (!actor) return NOT_ALLOWED;
    const next = z.object({ PRO: monthlyPrice, AGENCY: monthlyPrice }).parse(input);
    const before = await getPlanPricesFresh();
    const changed = (["PRO", "AGENCY"] as PaidPricingPlan[]).filter((plan) => next[plan] !== before[plan]);
    if (changed.length === 0) return { ok: true, message: "Nothing changed." };

    if (paymentsConfigured()) {
      for (const plan of changed) {
        for (const period of ["monthly", "annual"] as const) await checkoutPlanId(next, plan, period);
      }
    }

    await prisma.$transaction(async (tx) => {
      for (const plan of changed) {
        // The standard price needs no row: deleting it is "back to standard".
        if (next[plan] === STANDARD_PRICES[plan]) {
          await tx.planPrice.deleteMany({ where: { plan } });
        } else {
          await tx.planPrice.upsert({
            where: { plan },
            create: { plan, monthly: next[plan], updatedBy: actor },
            update: { monthly: next[plan], updatedBy: actor },
          });
        }
      }
      await audit(
        {
          actor,
          action: "platform.pricing",
          targetType: "platform",
          details: Object.fromEntries(changed.map((plan) => [plan, { from: before[plan], to: next[plan] }])),
        },
        tx,
      );
    });

    // Expire the cached prices now, then re-render the static pages that show them.
    revalidateTag(PLAN_PRICES_TAG, { expire: 0 });
    revalidatePath("/");
    revalidatePath("/pricing");
    const words = changed.map((plan) => `${PRICING[plan].name} ${formatRupees(next[plan])}`).join(", ");
    return done(`Live now: ${words} a month.`);
  } catch (e) {
    return fail(e);
  }
}
