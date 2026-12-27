"use server";

import { knownAuth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { isSupabaseConfigured } from "@/lib/supabase/server";
import { paymentsConfigured } from "@/lib/razorpay";

export async function getCheckoutAccount() {
  if (!isSupabaseConfigured() && process.env.NODE_ENV === "production") return { kind: "unavailable" } as const;
  const payments = paymentsConfigured();

  try {
    const auth = await knownAuth();
    if (auth.viewAs || auth.blocked) return { kind: "unavailable" } as const;
    if (!auth.email) return { kind: "signed-out", payments } as const;

    const memberships = auth.user
      ? await prisma.membership.findMany({
          where: { userId: auth.user.id, role: "ADMIN", workspace: { suspendedAt: null, deleteAt: null } },
          select: { workspace: { select: { id: true, name: true } } },
          orderBy: { createdAt: "asc" },
        })
      : [];

    return {
      kind: "signed-in" as const,
      payments,
      activeWorkspaceId: auth.user?.workspaceId,
      workspaces: memberships.map(({ workspace }) => workspace),
    };
  } catch {
    return { kind: "unavailable" } as const;
  }
}
