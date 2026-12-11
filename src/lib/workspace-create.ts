import { cookies } from "next/headers";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { getAuth } from "@/lib/auth";
import { SIGNUP_PLAN } from "@/lib/plans";
import { SCOPE_COOKIE } from "@/lib/scope";

// Not a "use server" file on purpose: nothing here is a public endpoint. The
// server actions that need it (onboarding's createWorkspace, checkout's
// createCheckoutWorkspace) call it after their own input checks.

export const workspaceNameSchema = z.string().trim().min(1).max(60);
export const MAX_ADMIN_WORKSPACES = 10;
export const BANNED_MESSAGE = "This account has been suspended. Contact Cue support.";

/**
 * The signed-in email creates a workspace, becomes its admin and switches to
 * it. Throws with a message the person can read when they may not.
 */
export async function createWorkspaceForSignedInUser(name: string) {
  const { email, viewAs, blocked } = await getAuth();
  if (!email) throw new Error("UNAUTHENTICATED");
  if (viewAs) throw new Error("Exit view mode first.");
  if (blocked?.kind === "banned") throw new Error(BANNED_MESSAGE);
  const wsName = workspaceNameSchema.parse(name);
  // Each workspace comes with its own allowances (invite emails, storage,
  // posts), so how many one person can run is capped.
  const adminOf = await prisma.membership.count({ where: { user: { email }, role: "ADMIN" } });
  if (adminOf >= MAX_ADMIN_WORKSPACES) {
    throw new Error(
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
  // A different workspace's client ids mean nothing here: drop the client scope.
  (await cookies()).set(SCOPE_COOKIE, "all", {
    path: "/",
    maxAge: 31536000,
    sameSite: "lax",
  });
  return { id: ws.id, name: ws.name };
}
