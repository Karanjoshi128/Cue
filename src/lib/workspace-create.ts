import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { ApiError } from "@/lib/api";
import { BANNED_MESSAGE, knownAuth } from "@/lib/auth";
import { SIGNUP_PLAN } from "@/lib/plans";
import { resetClientScope } from "@/lib/client-scope";

// Not a "use server" file on purpose: nothing here is a public endpoint. The
// server actions that need it (onboarding's createWorkspace, checkout's
// createCheckoutWorkspace) call it after their own input checks.

export const workspaceNameSchema = z.string().trim().min(1).max(60);
export const MAX_ADMIN_WORKSPACES = 10;

/**
 * The signed-in email creates a workspace, becomes its admin and switches to
 * it. Throws an ApiError, whose message they can read, when they may not.
 */
export async function createWorkspaceForSignedInUser(name: string) {
  const { email, viewAs, blocked } = await knownAuth();
  if (!email) throw new ApiError(401, "Sign in to continue.");
  if (viewAs) throw new ApiError(403, "Exit view mode first.");
  if (blocked?.kind === "banned") throw new ApiError(403, BANNED_MESSAGE);
  const wsName = workspaceNameSchema.parse(name);
  // Each workspace comes with its own allowances (invite emails, storage,
  // posts), so how many one person can run is capped.
  const adminOf = await prisma.membership.count({ where: { user: { email }, role: "ADMIN" } });
  if (adminOf >= MAX_ADMIN_WORKSPACES) {
    throw new ApiError(
      403,
      `You're already an admin of ${MAX_ADMIN_WORKSPACES} workspaces. Contact Cue support to add more.`,
    );
  }

  const ws = await prisma.$transaction(async (tx) => {
    // A new workspace is a new account: it starts on the sign-up tier.
    const ws = await tx.workspace.create({ data: { name: wsName, plan: SIGNUP_PLAN } });
    const existing = await tx.user.findUnique({ where: { email } });
    const user = existing
      ? await tx.user.update({
          where: { id: existing.id },
          data: { workspaceId: ws.id, role: "ADMIN" },
        })
      : await tx.user.create({
          data: { email, name: email.split("@")[0], role: "ADMIN", workspaceId: ws.id },
        });
    await tx.membership.create({
      data: { userId: user.id, workspaceId: ws.id, role: "ADMIN" },
    });
    return ws;
  });
  await resetClientScope();
  return { id: ws.id, name: ws.name };
}
