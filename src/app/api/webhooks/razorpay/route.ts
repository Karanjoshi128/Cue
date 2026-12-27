import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { verifyWebhookSignature } from "@/lib/razorpay";
import { syncSubscription } from "@/lib/billing";
import { completeGuestCheckout } from "@/lib/guest-checkout";
import { log } from "@/lib/log";

export const dynamic = "force-dynamic";

const subscriptionEvent = z.object({
  event: z.string().startsWith("subscription."),
  payload: z.object({
    subscription: z.object({ entity: z.object({ id: z.string().min(1).max(200) }) }),
  }),
});

/**
 * Razorpay's subscription events (dashboard → Webhooks, secret in
 * RAZORPAY_WEBHOOK_SECRET). Each one only says "look again": the
 * subscription is re-read from Razorpay's API, so duplicates and events out
 * of order are harmless. Anything but a 2xx makes Razorpay retry, so a
 * failed read answers 500.
 */
export async function POST(req: NextRequest) {
  const raw = await req.text();
  if (!verifyWebhookSignature(raw, req.headers.get("x-razorpay-signature"))) {
    return NextResponse.json({ error: "Bad signature" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Bad JSON" }, { status: 400 });
  }

  const parsed = subscriptionEvent.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ ok: true, ignored: true });
  }
  const { event, payload: { subscription: { entity: { id } } } } = parsed.data;
  const purchaseSignal = event === "subscription.charged" ? "charge"
    : event === "subscription.authenticated" || event === "subscription.activated" ? "transition" : undefined;

  try {
    const synced = await syncSubscription(id, undefined, purchaseSignal);
    if (synced) return NextResponse.json({ ok: true, known: true });
    // A pay-first checkout: its workspace is made once Razorpay says it's paid.
    const guest = await completeGuestCheckout(id);
    return NextResponse.json({ ok: true, known: !!guest, ...(guest ? { guest: guest.kind } : {}) });
  } catch (err) {
    log.error("billing", "webhook failed", { event, subscriptionId: id, err });
    return NextResponse.json({ error: "Sync failed" }, { status: 500 });
  }
}
