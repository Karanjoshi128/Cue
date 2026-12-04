"use server";

import { revalidatePath, revalidateTag } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { audit, getPlatformAdminEmail } from "@/lib/admin-guard";
import {
  isPlatformAdminEmail,
  readViewAsCookie,
  signViewAs,
  VIEW_AS_COOKIE,
  VIEW_AS_MINUTES,
} from "@/lib/platform-admin";
import type { Plan } from "@prisma/client";
import {
  FEATURES,
  formatBytes,
  getWorkspaceUsage,
  isEarlyFeature,
  isFeatureKey,
  LIMIT_LABELS,
  overLimits,
  PLAN_ORDER,
  PLANS,
} from "@/lib/plans";
import { updatePlatformSettings } from "@/lib/platform-settings";
import { SITE_THEME_KEYS, siteTheme } from "@/lib/site-themes";
import { SITE_THEME_TAG } from "@/lib/site-theme-server";
import { MAX_ATTEMPTS, rollUpPostStatus, staleProcessingWhere } from "@/lib/publish";
import { STUCK_AFTER_MS } from "@/lib/admin-data";
import { cueMediaKey, settingsFromConfig } from "@/lib/storage";
import { removeUnusedMedia } from "@/lib/media";
import { removedVideoProblem } from "@/lib/media-retention";
import { testStorage, type StorageTestResult } from "@/lib/storage-config";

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
  console.error("[admin] action failed:", e);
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
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
    const why = requiredReason.parse(reason);
    const ws = await prisma.workspace.update({
      where: { id: id.parse(workspaceId) },
      data: { suspendedAt: new Date(), suspendedReason: why },
      select: { id: true, name: true },
    });
    await audit({ actor, action: "workspace.suspend", targetType: "workspace", targetId: ws.id, workspaceId: ws.id, reason: why });
    return done(`${ws.name} is suspended.`);
  } catch (e) {
    return fail(e);
  }
}

export async function unsuspendWorkspace(workspaceId: string, reason?: string): Promise<AdminResult> {
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
    const ws = await prisma.workspace.update({
      where: { id: id.parse(workspaceId) },
      data: { suspendedAt: null, suspendedReason: null },
      select: { id: true, name: true },
    });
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
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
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
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
    if (!isFeatureKey(feature)) return { ok: false, error: "Unknown feature." };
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
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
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

/**
 * Deletes a workspace and everything in it. The admin must type its exact
 * name. Media in Cue's own bucket is removed too; a workspace's own bucket is
 * theirs and is left alone.
 */
export async function deleteWorkspace(workspaceId: string, confirmName: string, reason: string): Promise<AdminResult> {
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
    const why = requiredReason.parse(reason);
    const ws = await prisma.workspace.findUniqueOrThrow({
      where: { id: id.parse(workspaceId) },
      select: {
        id: true,
        name: true,
        memberships: { select: { user: { select: { email: true } } } },
      },
    });
    if (confirmName.trim() !== ws.name) {
      return { ok: false, error: "Type the workspace's name exactly to confirm." };
    }
    if (ws.memberships.some((m) => isPlatformAdminEmail(m.user.email))) {
      return { ok: false, error: "A platform admin belongs to this workspace. Remove them from it first." };
    }

    // Every object it kept in Cue's own bucket, whichever host it was served from.
    const media = await prisma.mediaAsset.findMany({
      where: { post: { client: { workspaceId: ws.id } } },
      select: { url: true },
    });
    const keys = [...new Set(media.map((m) => cueMediaKey(m.url)).filter((k): k is string => !!k))];
    const counts = await prisma.$transaction(async (tx) => {
      const history = await tx.postHistory.deleteMany({ where: { workspaceId: ws.id } });
      // Clients cascade to their posts, targets, media rows and comments.
      const clients = await tx.client.deleteMany({ where: { workspaceId: ws.id } });
      // People also in other workspaces keep their account: move them to one
      // of those. Only accounts that belong nowhere else are deleted.
      const homed = await tx.user.findMany({
        where: { workspaceId: ws.id },
        select: {
          id: true,
          memberships: {
            where: { workspaceId: { not: ws.id } },
            orderBy: { createdAt: "asc" },
            take: 1,
            select: { workspaceId: true, role: true },
          },
        },
      });
      for (const u of homed) {
        const next = u.memberships[0];
        if (next) {
          await tx.user.update({
            where: { id: u.id },
            data: { workspaceId: next.workspaceId, role: next.role },
          });
        }
      }
      const users = await tx.user.deleteMany({ where: { workspaceId: ws.id } });
      // API keys and the storage config cascade with the workspace.
      await tx.workspace.delete({ where: { id: ws.id } });
      return { history: history.count, clients: clients.count, users: users.count };
    }, { maxWait: 10_000, timeout: 120_000 });
    await audit({
      actor,
      action: "workspace.delete",
      targetType: "workspace",
      targetId: ws.id,
      workspaceId: ws.id,
      reason: why,
      details: { name: ws.name, ...counts, mediaObjects: keys.length },
    });
    // After the commit, and best effort: a stray object is harmless, a
    // half-deleted workspace is not. Only files no other workspace's post
    // still uses: media rows can share a file (see removeUnusedMedia).
    await removeUnusedMedia(media.map((m) => m.url));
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
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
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
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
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
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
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
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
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
export async function setUserRole(
  userId: string,
  role: string,
  workspaceId?: string | null,
  reason?: string,
): Promise<AdminResult> {
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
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
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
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

async function targetForAction(targetId: string) {
  return prisma.postTarget.findUniqueOrThrow({
    where: { id: id.parse(targetId) },
    select: {
      id: true,
      status: true,
      platform: true,
      postId: true,
      post: { select: { approval: true, client: { select: { workspaceId: true } } } },
    },
  });
}

/** Puts a failed target back in the queue for the publisher's next run. */
export async function retryTarget(targetId: string, reason?: string): Promise<AdminResult> {
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
    const t = await targetForAction(targetId);
    if (t.status !== "FAILED") return { ok: false, error: "Only failed posts can be retried." };
    if (t.post.approval !== "APPROVED") return { ok: false, error: "This post is waiting for approval in its workspace." };
    const gone = await removedVideoProblem(t.postId);
    if (gone) return { ok: false, error: gone };
    await prisma.$transaction([
      prisma.postTarget.update({ where: { id: t.id }, data: { status: "SCHEDULED", attempts: 0, error: null } }),
      prisma.post.update({ where: { id: t.postId }, data: { status: "PUBLISHING" } }),
    ]);
    await audit({ actor, action: "target.retry", targetType: "target", targetId: t.id, workspaceId: t.post.client.workspaceId, reason: optionalReason.parse(reason), details: { postId: t.postId, platform: t.platform } });
    return done("Queued. The publisher picks it up within 5 minutes.");
  } catch (e) {
    return fail(e);
  }
}

/** Stops a scheduled target from going out. */
export async function cancelTarget(targetId: string, reason: string): Promise<AdminResult> {
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
    const why = requiredReason.parse(reason);
    const t = await targetForAction(targetId);
    if (t.status !== "SCHEDULED") {
      return { ok: false, error: "Only posts still waiting to go out can be cancelled." };
    }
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
    await audit({ actor, action: "target.cancel", targetType: "target", targetId: t.id, workspaceId: t.post.client.workspaceId, reason: why, details: { postId: t.postId, platform: t.platform } });
    return done("Cancelled.");
  } catch (e) {
    return fail(e);
  }
}

/** Hands a target stuck mid-publish back to the queue. */
export async function releaseStuckTarget(targetId: string, reason?: string): Promise<AdminResult> {
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
    const t = await targetForAction(targetId);
    if (t.status !== "PROCESSING") return { ok: false, error: "It isn't stuck any more." };
    // Releasing one a live run still holds would publish it twice.
    const res = await prisma.postTarget.updateMany({
      where: { id: t.id, ...staleProcessingWhere(new Date(), STUCK_AFTER_MS) },
      data: { status: "SCHEDULED", error: "Released by Cue support after a publish attempt stalled." },
    });
    if (res.count === 0) {
      return { ok: false, error: "A publisher run picked it up under 10 minutes ago and may still be uploading. Try again later." };
    }
    await rollUpPostStatus(t.postId);
    await audit({ actor, action: "target.release", targetType: "target", targetId: t.id, workspaceId: t.post.client.workspaceId, reason: optionalReason.parse(reason), details: { postId: t.postId, platform: t.platform } });
    return done("Released. The publisher retries it within 5 minutes.");
  } catch (e) {
    return fail(e);
  }
}

// ---------------------------------------------------------------------------
// API keys and storage
// ---------------------------------------------------------------------------

export async function adminRevokeApiKey(keyId: string, reason?: string): Promise<AdminResult> {
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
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
  const actor = await getPlatformAdminEmail();
  if (!actor) return { ok: false, checks: [], error: "Not found." };
  try {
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
    console.error("[admin] storage retest failed:", e);
    return { ok: false, checks: [], error: "Couldn't run the test. Try again." };
  }
}

/** Sends a workspace's uploads back to Cue's storage. */
export async function adminRemoveStorage(workspaceId: string, reason: string): Promise<AdminResult> {
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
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
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
    const why = paused ? requiredReason.parse(reason) : optionalReason.parse(reason);
    await updatePlatformSettings({ publishingPaused: paused, pausedReason: paused ? why : null, updatedBy: actor });
    await audit({ actor, action: paused ? "platform.pause" : "platform.resume", targetType: "platform", reason: why });
    return done(paused ? "Publishing is paused everywhere." : "Publishing resumed. Overdue posts go out on the next run.");
  } catch (e) {
    return fail(e);
  }
}

export async function setAnnouncement(text: string, tone: string): Promise<AdminResult> {
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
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
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
    await updatePlatformSettings({ announcement: null, announcementAt: null, updatedBy: actor });
    await audit({ actor, action: "platform.announce_clear", targetType: "platform" });
    return done("Banner removed.");
  } catch (e) {
    return fail(e);
  }
}

export async function setSiteTheme(key: string): Promise<AdminResult> {
  const actor = await getPlatformAdminEmail();
  if (!actor) return NOT_ALLOWED;
  try {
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
