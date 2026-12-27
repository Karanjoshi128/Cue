import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/admin-guard";
import { log } from "@/lib/log";
import { isPlatformAdminEmail } from "@/lib/platform-admin";
import { cueMediaKey } from "@/lib/storage";
import { removeUnusedMedia } from "@/lib/media";
import { cancelWorkspaceSubscriptions } from "@/lib/billing";

// Deleting a workspace from /admin. "Delete" schedules it DELETE_AFTER_DAYS
// out: it's suspended meanwhile (members locked out, API refused, nothing
// publishes) and an admin can restore it. The hourly clean-up job
// (POST /api/cron/media-retention) then deletes due ones for good, and an
// admin can also delete a scheduled one at once after a fresh sign-in.

export const DELETE_AFTER_DAYS = 30;
/** The customer-facing reason while a workspace waits to be deleted. */
export const SCHEDULED_REASON = "This workspace is scheduled for deletion.";
/** Who the audit log names for deletions the clean-up job carries out. */
export const SYSTEM_ACTOR = "system";

/**
 * Deletes a workspace and everything in it, for good. Media in Cue's own
 * bucket is removed too; a workspace's own bucket is theirs and left alone.
 * People who also belong to other workspaces keep their account.
 */
export async function purgeWorkspace(workspaceId: string) {
  const ws = await prisma.workspace.findUniqueOrThrow({
    where: { id: workspaceId },
    select: { id: true, name: true },
  });
  // Stop any paid plan first. If Razorpay refuses, this throws and the
  // workspace stays (the hourly clean-up retries): never delete a workspace
  // that is still being charged.
  await cancelWorkspaceSubscriptions(ws.id);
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
  // After the commit, and best effort: a stray object is harmless, a
  // half-deleted workspace is not. Only files no other workspace's post
  // still uses: media rows can share a file (see removeUnusedMedia).
  await removeUnusedMedia(media.map((m) => m.url));
  return { name: ws.name, ...counts, mediaObjects: keys.length };
}

/** True when a platform admin belongs to the workspace (those are never deleted). */
export async function hasPlatformAdminMember(workspaceId: string) {
  const members = await prisma.membership.findMany({
    where: { workspaceId },
    select: { user: { select: { email: true } } },
  });
  return members.some((m) => isPlatformAdminEmail(m.user.email));
}

/**
 * The clean-up job's part: deletes workspaces whose 30 days are up. A few per
 * run, so one slow deletion can't hold up the job; the rest go next hour.
 */
export async function purgeDueWorkspaces(now = new Date()) {
  const due = await prisma.workspace.findMany({
    where: { deleteAt: { lte: now } },
    orderBy: { deleteAt: "asc" },
    take: 3,
    select: { id: true },
  });
  let deleted = 0;
  const errors: string[] = [];
  for (const { id } of due) {
    try {
      // A platform admin joined since it was scheduled: leave it for a person.
      if (await hasPlatformAdminMember(id)) {
        errors.push(`${id}: a platform admin belongs to it`);
        continue;
      }
      const result = await purgeWorkspace(id);
      await audit({
        actor: SYSTEM_ACTOR,
        action: "workspace.delete",
        targetType: "workspace",
        targetId: id,
        workspaceId: id,
        reason: `Scheduled deletion (${DELETE_AFTER_DAYS} days after an admin deleted it)`,
        details: { ...result, scheduled: true },
      });
      deleted++;
    } catch (e) {
      log.error("workspace-deletion", "purge failed", { workspaceId: id, err: e });
      errors.push(`${id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { workspacesDeleted: deleted, ...(errors.length ? { workspaceDeleteErrors: errors.length } : {}) };
}
