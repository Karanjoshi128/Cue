import { notFound } from "next/navigation";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { knownAuth } from "@/lib/auth";
import { createClient, isSupabaseConfigured } from "@/lib/supabase/server";
import { isPlatformAdminEmail } from "@/lib/platform-admin";
import { mobileAdminPrincipal } from "@/lib/mobile/principal";

// Gatekeeping and the audit trail for the platform admin panel.

/** The signed-in platform admin's email, or null for everyone else. */
export async function getPlatformAdminEmail(): Promise<string | null> {
  const mobile = mobileAdminPrincipal.getStore();
  if (mobile) return isPlatformAdminEmail(mobile.email) ? mobile.email : null;
  const { email } = await knownAuth();
  return isPlatformAdminEmail(email) ? email : null;
}

/**
 * For admin pages and data loaders: anyone who isn't a platform admin gets a
 * plain 404, so the panel's existence isn't advertised. Called in every
 * loader, not just the layout, since a layout check alone doesn't cover
 * every way a page's data can be requested.
 */
export async function requirePlatformAdmin(): Promise<string> {
  const email = await getPlatformAdminEmail();
  if (!email) notFound();
  return email;
}

/** How recent a sign-in must be for the most dangerous actions ("sudo mode"). */
export const FRESH_SIGN_IN_MINUTES = 15;

/**
 * Whether the admin signed in (entered an email code) in the last
 * FRESH_SIGN_IN_MINUTES, like GitHub's sudo mode: a stolen or forgotten-open
 * session alone can't delete a workspace for good. The time comes from the
 * session token's `amr` claim, which keeps the sign-in time across token
 * refreshes. Missing or unreadable counts as not recent.
 */
export async function signedInRecently(): Promise<boolean> {
  const mobile = mobileAdminPrincipal.getStore();
  if (mobile) {
    const age = Date.now() - mobile.verifiedAt.getTime();
    return age >= 0 && age <= FRESH_SIGN_IN_MINUTES * 60_000;
  }
  if (!isSupabaseConfigured()) {
    // Local dev has no sign-in at all. CUE_DEV_STALE_SIGN_IN=1 shows the
    // "sign in again" path; production never gets here (getAuth fails closed).
    return process.env.NODE_ENV !== "production" && process.env.CUE_DEV_STALE_SIGN_IN !== "1";
  }
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  const amr: unknown = data?.claims.amr;
  const times = Array.isArray(amr)
    ? amr.map((a) => (a && typeof a === "object" && typeof (a as { timestamp?: unknown }).timestamp === "number" ? (a as { timestamp: number }).timestamp : 0))
    : [];
  const at = Math.max(0, ...times) * 1000;
  return at > 0 && Date.now() - at <= FRESH_SIGN_IN_MINUTES * 60_000;
}

export interface AuditEntry {
  actor: string;
  action: string;
  targetType: "workspace" | "user" | "post" | "target" | "apiKey" | "storage" | "platform" | "mailer";
  targetId?: string | null;
  workspaceId?: string | null;
  reason?: string | null;
  details?: Prisma.InputJsonValue;
}

/**
 * Records an admin action. Pass a transaction client to write the row in the
 * same transaction as the change, so the change can't happen unlogged.
 */
export async function audit(entry: AuditEntry, db: Prisma.TransactionClient = prisma) {
  await db.adminAuditLog.create({
    data: {
      actorEmail: entry.actor,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId ?? null,
      workspaceId: entry.workspaceId ?? null,
      reason: entry.reason?.trim() || null,
      details: entry.details,
    },
  });
}
