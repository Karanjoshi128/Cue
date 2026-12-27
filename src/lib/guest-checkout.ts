import crypto from "crypto";
import { resolve4, resolve6, resolveMx } from "dns/promises";
import { prisma } from "@/lib/prisma";
import { PLANS, SIGNUP_PLAN } from "@/lib/plans";
import { isGranting, syncSubscription } from "@/lib/billing";
import { fetchSubscription, type RazorpaySubscription } from "@/lib/razorpay";
import { appUrl, escapeHtml } from "@/lib/invites";
import { log } from "@/lib/log";

// Pay first, sign in after. Someone who isn't signed in gives an email and a
// workspace name, then pays. Only once Razorpay confirms the payment does Cue
// create the workspace (on the plan paid for), make that email its admin and
// email them. They sign in later with the usual code, which is where Cue
// learns the inbox is theirs; until then nobody else can open the workspace.
//
// An email that already has a Cue account gets a new workspace added to it,
// shown in their workspace switcher: checkout never says whether an email is
// registered.

const FROM = process.env.BILLING_FROM ?? "Cue <hello@trycue.space>";

/** Throwaway inboxes: a paid workspace on one would be lost when it expires. */
const DISPOSABLE = new Set([
  "mailinator.com", "guerrillamail.com", "guerrillamail.net", "sharklasers.com", "10minutemail.com",
  "temp-mail.org", "tempmail.com", "yopmail.com", "trashmail.com", "getnada.com", "dispostable.com",
  "maildrop.cc", "throwawaymail.com", "mailnesia.com", "fakeinbox.com", "tempail.com", "emailondeck.com",
]);

const DNS_TIMEOUT_MS = 3000;
const NO_SUCH_DOMAIN = new Set(["ENOTFOUND", "ENODATA", "NXDOMAIN", "ESERVFAIL"]);

async function hasAny(lookup: Promise<unknown[]>): Promise<boolean | null> {
  try {
    const rows = await lookup;
    return rows.length > 0;
  } catch (e) {
    const code = (e as { code?: string }).code ?? "";
    return NO_SUCH_DOMAIN.has(code) ? false : null; // null: couldn't tell
  }
}

/**
 * Checks the address can receive mail at all (it can't check the inbox is the
 * buyer's: signing in does that). Returns a message to show, or null if fine.
 * A DNS lookup that times out or errors lets the address through.
 */
export async function emailProblem(email: string): Promise<string | null> {
  const domain = email.split("@")[1]?.toLowerCase() ?? "";
  if (DISPOSABLE.has(domain)) return "Use an email you'll keep: your Cue login goes to it.";
  if (process.env.NODE_ENV !== "production" && process.env.CUE_SKIP_MX_CHECK === "1") return null;

  const timeout = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), DNS_TIMEOUT_MS));
  const check = (async () => {
    const mx = await hasAny(resolveMx(domain));
    if (mx !== false) return mx;
    // No MX record: mail goes to the domain's own address, if it has one.
    const [a, aaaa] = await Promise.all([hasAny(resolve4(domain)), hasAny(resolve6(domain))]);
    if (a || aaaa) return true;
    return a === null || aaaa === null ? null : false;
  })();
  const found = await Promise.race([check, timeout]);
  return found === false ? `${domain} can't receive email. Check the spelling.` : null;
}

export function hashIp(ip: string | null): string | null {
  return ip ? crypto.createHash("sha256").update(ip).digest("hex") : null;
}

type Fulfilled = { workspaceId: string; workspaceName: string; email: string; existingAccount: boolean };

/**
 * Makes the workspace a paid guest checkout bought. Runs once per checkout
 * however many times it's called (browser callback and webhooks can race):
 * the first caller claims the row, later ones read what it made.
 */
async function fulfil(pendingId: string): Promise<{ made: Fulfilled; created: boolean }> {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.pendingCheckout.updateMany({
      where: { id: pendingId, fulfilledAt: null },
      data: { fulfilledAt: new Date() },
    });
    const pending = await tx.pendingCheckout.findUniqueOrThrow({ where: { id: pendingId } });
    const existing = await tx.user.findUnique({
      where: { email: pending.email },
      select: { id: true, _count: { select: { memberships: true } } },
    });
    if (count === 0) {
      // Already made by another call (it held the row lock until it committed).
      const ws = await tx.workspace.findUniqueOrThrow({ where: { id: pending.workspaceId! }, select: { id: true, name: true } });
      return {
        made: { workspaceId: ws.id, workspaceName: ws.name, email: pending.email, existingAccount: false },
        created: false,
      };
    }

    // The plan itself is set by syncSubscription from Razorpay's record.
    const ws = await tx.workspace.create({ data: { name: pending.workspaceName, plan: SIGNUP_PLAN } });
    const user = existing
      ? existing._count.memberships === 0
        ? await tx.user.update({ where: { id: existing.id }, data: { workspaceId: ws.id, role: "ADMIN" } })
        : existing // keep the workspace they're working in; the new one is in their switcher
      : await tx.user.create({
          data: { email: pending.email, name: pending.email.split("@")[0], role: "ADMIN", workspaceId: ws.id },
        });
    await tx.membership.create({ data: { userId: user.id, workspaceId: ws.id, role: "ADMIN" } });
    await tx.subscription.create({
      data: {
        workspaceId: ws.id,
        razorpaySubscriptionId: pending.razorpaySubscriptionId,
        razorpayPlanId: pending.razorpayPlanId,
        plan: pending.plan,
        period: pending.period,
        status: "created",
        createdByEmail: pending.email,
      },
    });
    await tx.pendingCheckout.update({ where: { id: pending.id }, data: { workspaceId: ws.id } });
    return {
      made: { workspaceId: ws.id, workspaceName: ws.name, email: pending.email, existingAccount: !!existing },
      created: true,
    };
  });
}

export type GuestCheckoutState =
  | {
      kind: "ready"; active: boolean; plan: string; workspace: string; email: string; existingAccount: boolean;
      /** The welcome email went out just now. */
      emailed: boolean;
    }
  | { kind: "waiting"; email: string };

/**
 * Finishes a guest checkout once Razorpay says it's paid: makes the workspace,
 * sets its plan from Razorpay and sends the welcome email (first time only).
 * Returns null when the subscription isn't a guest checkout; "waiting" while
 * Razorpay hasn't confirmed the payment yet (the webhook finishes it then).
 */
export async function completeGuestCheckout(
  razorpaySubscriptionId: string,
  remote?: RazorpaySubscription,
): Promise<GuestCheckoutState | null> {
  const pending = await prisma.pendingCheckout.findUnique({ where: { razorpaySubscriptionId } });
  if (!pending) return null;
  const live = remote ?? (await fetchSubscription(razorpaySubscriptionId));
  if (!pending.fulfilledAt && !isGranting(live.status)) return { kind: "waiting", email: pending.email };

  const { made, created } = await fulfil(pending.id);
  const synced = await syncSubscription(razorpaySubscriptionId, live, "charge");
  const plan = PLANS[pending.plan].label;
  const emailed =
    created &&
    (await sendWelcomeEmail({ to: made.email, workspaceName: made.workspaceName, plan, existingAccount: made.existingAccount }).catch((e) => {
      log.error("billing", "welcome email failed", { err: e });
      return false;
    }));
  return {
    kind: "ready",
    active: !!synced && isGranting(synced.status),
    plan,
    workspace: made.workspaceName,
    email: made.email,
    existingAccount: made.existingAccount,
    emailed,
  };
}

async function sendWelcomeEmail(args: { to: string; workspaceName: string; plan: string; existingAccount: boolean }): Promise<boolean> {
  const key = process.env.RESEND_API_KEY;
  if (!key) return false;
  const login = `${appUrl()}/login`;
  const ws = escapeHtml(args.workspaceName);
  const to = escapeHtml(args.to);
  const where = args.existingAccount
    ? "It's added to your Cue account: after you sign in, pick it from the workspace menu."
    : "Sign in with this email address and you'll land in it.";
  const html = `<!doctype html><html><body style="margin:0;background:#f6f4ef;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#15151f">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:40px 16px">
<table role="presentation" width="100%" style="max-width:480px;background:#ffffff;border:1px solid #e7e3da;border-radius:16px" cellpadding="0" cellspacing="0">
<tr><td style="padding:32px 32px 8px"><img src="${appUrl()}/brand/cue-logo-horizontal.png" alt="Cue" height="28" style="display:block"></td></tr>
<tr><td style="padding:16px 32px 0">
<h1 style="margin:0 0 12px;font-size:22px;line-height:1.3;font-weight:600">Your Cue ${escapeHtml(args.plan)} workspace is ready</h1>
<p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:#4a4a57">Thanks for your payment. <strong>${ws}</strong> is on Cue ${escapeHtml(args.plan)}. ${escapeHtml(where)}</p>
<a href="${login}" style="display:inline-block;background:#6e5dff;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:10px">Sign in to Cue</a>
<p style="margin:24px 0 0;font-size:13px;line-height:1.6;color:#6b6b78">Sign in with <strong>${to}</strong>. We'll email you a code; there's no password. Razorpay sends the payment receipt separately.</p>
</td></tr>
<tr><td style="padding:24px 32px 32px;font-size:12px;line-height:1.6;color:#8a8a96;border-top:1px solid #eeeae2">Didn't buy Cue? Reply to this email and we'll sort it out.</td></tr>
</table></td></tr></table></body></html>`;
  const text = `Thanks for your payment. ${args.workspaceName} is on Cue ${args.plan}. ${where}

Sign in: ${login}
Use ${args.to}. We'll email you a code; there's no password. Razorpay sends the payment receipt separately.

Didn't buy Cue? Reply to this email and we'll sort it out.`;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: FROM,
      to: [args.to],
      reply_to: "hello@trycue.space",
      subject: `Your Cue ${args.plan} workspace is ready`,
      html,
      text,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return true;
}
