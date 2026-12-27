"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { z } from "zod";
import { getAuth, type AuthState } from "@/lib/auth";
import { ApiError } from "@/lib/api";
import { prisma } from "@/lib/prisma";
import type { ActionResult } from "@/lib/action-result";
import { PRICING, type BillingPeriod, type PaidPricingPlan } from "@/lib/pricing";
import { PLANS } from "@/lib/plans";
import {
  cancelRazorpaySubscription,
  checkoutPlanId,
  createSubscription,
  paymentsConfigured,
  razorpayKeyId,
  TOTAL_COUNT,
  verifyCheckoutSignature,
} from "@/lib/razorpay";
import { currentSubscription, isGranting, syncSubscription } from "@/lib/billing";
import { createWorkspaceForSignedInUser, workspaceNameSchema } from "@/lib/workspace-create";
import { completeGuestCheckout, emailProblem, hashIp } from "@/lib/guest-checkout";
import { getPlanPricesFresh } from "@/lib/plan-prices";
import { clientIp, takeLimit } from "@/lib/rate-limit";
import { SIGN_IN_UNREACHABLE } from "@/lib/sign-in-unreachable";
import { log } from "@/lib/log";

// Checkout and auto-renew controls. Only a workspace admin can pay for or
// cancel a workspace's plan. Failures are returned, not thrown, so the
// customer reads the real reason (see action-result.ts).

const NOT_AVAILABLE =
  "Online payment isn't available right now. Email hello@trycue.space and we'll set up your plan.";
const SIGN_IN = "Sign in to continue.";
/** Checkout attempts one workspace may start per hour (each makes a Razorpay subscription). */
const STARTS_PER_HOUR = 10;

/** Guest checkouts one IP address, and one email, may start per hour. */
const GUEST_STARTS_PER_IP = 6;
const GUEST_STARTS_PER_EMAIL = 4;

const fail = (error: string) => ({ ok: false as const, error });

/** The signed-in person's ADMIN membership of a live workspace, or null. */
async function adminWorkspace(auth: AuthState, workspaceId: string) {
  if (!auth.user || !auth.email || auth.viewAs || auth.blocked) return null;
  const m = await prisma.membership.findFirst({
    where: {
      userId: auth.user.id,
      workspaceId,
      role: "ADMIN",
      workspace: { suspendedAt: null, deleteAt: null },
    },
    select: { workspace: { select: { id: true, name: true, plan: true } } },
  });
  return m ? { email: auth.email, workspace: m.workspace } : null;
}

const startInput = z.object({
  workspaceId: z.string().min(1).max(100),
  plan: z.enum(["PRO", "AGENCY"]),
  period: z.enum(["monthly", "annual"]),
});

export type CheckoutStart = {
  keyId: string;
  subscriptionId: string;
  email: string;
  description: string;
};

/** Creates the Razorpay subscription the checkout window will authorise. */
export async function startCheckout(input: unknown): Promise<ActionResult<CheckoutStart>> {
  const parsed = startInput.safeParse(input);
  if (!parsed.success) return fail("Choose a plan and billing period.");
  const { workspaceId, plan, period } = parsed.data as {
    workspaceId: string;
    plan: PaidPricingPlan;
    period: BillingPeriod;
  };
  if (!paymentsConfigured()) return fail(NOT_AVAILABLE);

  const auth = await getAuth();
  if (auth.unreachable) return fail(SIGN_IN_UNREACHABLE);
  const admin = await adminWorkspace(auth, workspaceId);
  if (!admin) return fail("Only an admin of this workspace can buy a plan for it. " + SIGN_IN);
  const { workspace, email } = admin;
  if (workspace.plan === "UNLIMITED") return fail(`${workspace.name} already has every feature.`);

  const existing = await currentSubscription(workspace.id);
  if (existing) {
    return fail(
      `${workspace.name} already pays for ${PLANS[existing.plan].label} (${existing.period}). ` +
        "To change plans, email hello@trycue.space.",
    );
  }
  const recent = await prisma.subscription.count({
    where: { workspaceId: workspace.id, createdAt: { gt: new Date(Date.now() - 60 * 60 * 1000) } },
  });
  if (recent >= STARTS_PER_HOUR) return fail("Too many checkout attempts. Try again in an hour.");

  try {
    const planId = await checkoutPlanId(await getPlanPricesFresh(), plan, period);
    const sub = await createSubscription({
      planId,
      totalCount: TOTAL_COUNT[period],
      notes: { workspaceId: workspace.id, plan, period },
    });
    await prisma.subscription.create({
      data: {
        workspaceId: workspace.id,
        razorpaySubscriptionId: sub.id,
        razorpayPlanId: planId,
        plan,
        period,
        status: sub.status,
        createdByEmail: email,
      },
    });
    return {
      ok: true,
      data: {
        keyId: razorpayKeyId(),
        subscriptionId: sub.id,
        email,
        description: `Cue ${PRICING[plan].name}, ${period === "annual" ? "billed yearly" : "billed monthly"} · ${workspace.name}`,
      },
    };
  } catch (e) {
    log.error("billing", "checkout start failed", { workspaceId: workspace.id, err: e });
    return fail("We couldn't start the payment. Try again in a minute, or email hello@trycue.space.");
  }
}

/**
 * A first-time buyer who just signed in has no workspace to put the plan on:
 * this makes one inside checkout, so they pay without leaving for onboarding.
 * Only for people who admin no workspace yet; everyone else picks one.
 */
export async function createCheckoutWorkspace(input: unknown): Promise<ActionResult<{ id: string; name: string }>> {
  const parsed = z.object({ name: workspaceNameSchema }).safeParse(input);
  if (!parsed.success) return fail("Enter a workspace name (up to 60 characters).");
  if (!paymentsConfigured()) return fail(NOT_AVAILABLE);
  const auth = await getAuth();
  if (auth.unreachable) return fail(SIGN_IN_UNREACHABLE);
  if (!auth.email || auth.viewAs || auth.blocked) return fail(SIGN_IN);
  if (auth.user) {
    const adminOf = await prisma.membership.count({ where: { userId: auth.user.id, role: "ADMIN" } });
    if (adminOf > 0) return fail("Choose one of your workspaces for this plan.");
  }
  try {
    return { ok: true, data: await createWorkspaceForSignedInUser(parsed.data.name) };
  } catch (e) {
    log.error("billing", "checkout workspace failed", { err: e });
    return fail(e instanceof ApiError ? e.message : "We couldn't create the workspace. Try again.");
  }
}

const guestInput = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  workspaceName: workspaceNameSchema,
  plan: z.enum(["PRO", "AGENCY"]),
  period: z.enum(["monthly", "annual"]),
  captcha: z.string().max(4096).nullish(),
});

/** Cloudflare Turnstile, checked only once TURNSTILE_SECRET_KEY is set. */
async function captchaPasses(token: string | null | undefined, ip: string | null): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return true;
  if (!token) return false;
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: new URLSearchParams({ secret, response: token, ...(ip ? { remoteip: ip } : {}) }),
      signal: AbortSignal.timeout(5000),
    });
    return ((await res.json()) as { success?: boolean }).success === true;
  } catch {
    return false;
  }
}

/**
 * Pay first, sign in after (src/lib/guest-checkout.ts): someone who isn't
 * signed in pays for a new workspace for their email. Nothing but the
 * pending checkout exists until Razorpay confirms the payment.
 */
export async function startGuestCheckout(input: unknown): Promise<ActionResult<CheckoutStart>> {
  const parsed = guestInput.safeParse(input);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    return fail(field === "email" ? "Enter a valid email address." : field === "workspaceName"
      ? "Enter a workspace name (up to 60 characters)." : "Choose a plan and billing period.");
  }
  const { email, workspaceName, captcha } = parsed.data;
  const { plan, period } = parsed.data as { plan: PaidPricingPlan; period: BillingPeriod };
  if (!paymentsConfigured()) return fail(NOT_AVAILABLE);

  const auth = await getAuth();
  if (auth.unreachable) return fail(SIGN_IN_UNREACHABLE);
  if (auth.email) return fail("You're signed in. Reload the page to pay for one of your workspaces.");

  const ip = clientIp(await headers());
  if (takeLimit("guest-checkout", ip)) return fail("Too many checkout attempts. Try again in a few minutes.");
  if (!(await captchaPasses(captcha, ip))) return fail("The browser check didn't pass. Wait a moment and try again.");

  const banned = await prisma.user.findFirst({ where: { email, bannedAt: { not: null } }, select: { id: true } });
  if (banned) return fail("This email can't be used to buy Cue. Email hello@trycue.space.");
  const problem = await emailProblem(email);
  if (problem) return fail(problem);

  const ipHash = hashIp(ip);
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const [byIp, byEmail] = await Promise.all([
    ipHash ? prisma.pendingCheckout.count({ where: { ipHash, createdAt: { gt: hourAgo } } }) : 0,
    prisma.pendingCheckout.count({ where: { email, createdAt: { gt: hourAgo } } }),
  ]);
  if (byIp >= GUEST_STARTS_PER_IP || byEmail >= GUEST_STARTS_PER_EMAIL) {
    return fail("Too many checkout attempts. Try again in an hour.");
  }

  try {
    const planId = await checkoutPlanId(await getPlanPricesFresh(), plan, period);
    const sub = await createSubscription({
      planId,
      totalCount: TOTAL_COUNT[period],
      notes: { email, plan, period, guest: "1" },
    });
    await prisma.pendingCheckout.create({
      data: { razorpaySubscriptionId: sub.id, razorpayPlanId: planId, email, workspaceName, plan, period, ipHash },
    });
    return {
      ok: true,
      data: {
        keyId: razorpayKeyId(),
        subscriptionId: sub.id,
        email,
        description: `Cue ${PRICING[plan].name}, ${period === "annual" ? "billed yearly" : "billed monthly"} · ${workspaceName}`,
      },
    };
  } catch (e) {
    log.error("billing", "guest checkout start failed", { err: e });
    return fail("We couldn't start the payment. Try again in a minute, or email hello@trycue.space.");
  }
}

export type CheckoutDone = {
  active: boolean;
  plan: string;
  workspace: string;
  /** Set for a pay-first checkout: the email to sign in with. */
  signInEmail?: string;
  existingAccount?: boolean;
  /** Cue emailed them how to sign in. */
  emailed?: boolean;
};

const confirmInput = z.object({
  razorpay_payment_id: z.string().min(1).max(100),
  razorpay_subscription_id: z.string().min(1).max(100),
  razorpay_signature: z.string().min(1).max(200),
});

/**
 * Checkout's success callback. The signature proves Razorpay sent it; the
 * plan itself is set from Razorpay's own record of the subscription.
 */
export async function confirmCheckout(input: unknown): Promise<ActionResult<CheckoutDone>> {
  const parsed = confirmInput.safeParse(input);
  if (!parsed.success) return fail("The payment response was incomplete.");
  const p = parsed.data;
  if (!verifyCheckoutSignature(p.razorpay_payment_id, p.razorpay_subscription_id, p.razorpay_signature)) {
    return fail("We couldn't verify this payment. If you were charged, email hello@trycue.space.");
  }

  // Pay-first checkout: the signature is the proof; nobody is signed in yet.
  try {
    const guest = await completeGuestCheckout(p.razorpay_subscription_id);
    if (guest?.kind === "ready") {
      return {
        ok: true,
        data: {
          active: guest.active,
          plan: guest.plan,
          workspace: guest.workspace,
          signInEmail: guest.email,
          existingAccount: guest.existingAccount,
          emailed: guest.emailed,
        },
      };
    }
    if (guest?.kind === "waiting") {
      return { ok: true, data: { active: false, plan: "", workspace: "", signInEmail: guest.email } };
    }
  } catch (e) {
    log.error("billing", "guest checkout confirm failed", { subscriptionId: p.razorpay_subscription_id, err: e });
    // Paid: the webhook makes the workspace when Razorpay is reachable again.
    return { ok: true, data: { active: false, plan: "", workspace: "", signInEmail: "" } };
  }
  const row = await prisma.subscription.findUnique({
    where: { razorpaySubscriptionId: p.razorpay_subscription_id },
    select: { workspaceId: true, status: true },
  });
  if (!row) return fail(SIGN_IN);
  const auth = await getAuth();
  if (auth.unreachable) {
    // Nobody can say who this is while the sign-in service is down. Razorpay's
    // signature is proof enough to switch on what was just paid for: left
    // undone, the plan would still look unpaid, and they could pay for it
    // again. It never expires, though, so it is good for nothing else.
    if (row.status !== "created") return { ok: true, data: { active: false, plan: "", workspace: "" } };
  } else if (!(await adminWorkspace(auth, row.workspaceId))) {
    return fail(SIGN_IN);
  }
  try {
    const synced = await syncSubscription(p.razorpay_subscription_id, undefined, "charge");
    if (!synced) return fail(SIGN_IN);
    const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: row.workspaceId }, select: { name: true } });
    revalidatePath("/settings");
    return {
      ok: true,
      data: { active: isGranting(synced.status), plan: PLANS[synced.plan].label, workspace: ws.name },
    };
  } catch (e) {
    log.error("billing", "checkout confirm failed", { workspaceId: row.workspaceId, err: e });
    // Paid, but Razorpay couldn't be read back: the webhook finishes the job.
    return { ok: true, data: { active: false, plan: "", workspace: "" } };
  }
}

/**
 * Stops auto-renew for the active workspace's plan. A subscription already
 * charged keeps the plan to the end of the period it paid for; one not yet
 * charged ends now.
 */
export async function cancelAutoRenew(): Promise<ActionResult<{ until: string | null }>> {
  const auth = await getAuth();
  if (auth.unreachable) return fail(SIGN_IN_UNREACHABLE);
  if (!auth.user) return fail(SIGN_IN);
  if (!(await adminWorkspace(auth, auth.user.workspaceId))) return fail("Only a workspace admin can change billing.");
  const sub = await currentSubscription(auth.user.workspaceId);
  if (!sub) return fail("This workspace has no plan that renews.");
  if (sub.cancelAtPeriodEnd) return { ok: true, data: { until: sub.currentEnd?.toISOString() ?? null } };
  const atCycleEnd = sub.status === "active";
  try {
    const remote = await cancelRazorpaySubscription(sub.razorpaySubscriptionId, atCycleEnd);
    await prisma.subscription.update({ where: { id: sub.id }, data: { cancelAtPeriodEnd: atCycleEnd } });
    const synced = await syncSubscription(sub.razorpaySubscriptionId, remote);
    revalidatePath("/settings");
    return { ok: true, data: { until: atCycleEnd ? (synced?.currentEnd?.toISOString() ?? null) : null } };
  } catch (e) {
    log.error("billing", "cancel failed", { workspaceId: auth.user.workspaceId, err: e });
    return fail("We couldn't reach Razorpay to cancel. Try again, or email hello@trycue.space.");
  }
}
