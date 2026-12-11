import { NextRequest, NextResponse } from "next/server";
import { verifyWebhookSignature } from "@/lib/razorpay";
import { syncSubscription } from "@/lib/billing";
import { completeGuestCheckout } from "@/lib/guest-checkout";

export const dynamic = "force-dynamic";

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

  let event: { event?: unknown; payload?: { subscription?: { entity?: { id?: unknown } } } };
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Bad JSON" }, { status: 400 });
  }

  const id = event.payload?.subscription?.entity?.id;
  if (typeof event.event !== "string" || !event.event.startsWith("subscription.") || typeof id !== "string") {
    return NextResponse.json({ ok: true, ignored: true });
  }

  try {
    const synced = await syncSubscription(id);
    if (synced) return NextResponse.json({ ok: true, known: true });
    // A pay-first checkout: its workspace is made once Razorpay says it's paid.
    const guest = await completeGuestCheckout(id);
    return NextResponse.json({ ok: true, known: !!guest, ...(guest ? { guest: guest.kind } : {}) });
  } catch (err) {
    console.error(`[billing] webhook ${event.event} for ${id} failed:`, err);
    return NextResponse.json({ error: "Sync failed" }, { status: 500 });
  }
}
