"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { cancelAutoRenew } from "@/lib/billing-actions";
import { unwrap } from "@/lib/action-result";
import { Button, buttonVariants } from "@/components/ui/button";

export type BillingSummary = {
  plan: string;
  period: string;
  status: string;
  /** ISO date the paid period ends (and the next charge, unless cancelled). */
  currentEnd: string | null;
  cancelAtPeriodEnd: boolean;
};

const day = (iso: string) =>
  new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" });

/** Settings > Plan and usage: the Razorpay subscription paying for the plan. */
export function BillingPanel({
  billing,
  canManage,
  canUpgrade,
}: {
  billing: BillingSummary | null;
  /** Workspace admins only. */
  canManage: boolean;
  /** On Free, with online payment available. */
  canUpgrade: boolean;
}) {
  const [cancelled, setCancelled] = useState(billing?.cancelAtPeriodEnd ?? false);
  const [confirming, setConfirming] = useState(false);
  const [pending, startTransition] = useTransition();

  if (!billing) {
    if (!canManage || !canUpgrade) return null;
    return (
      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t pt-5 text-sm">
        <p className="text-muted-foreground">Need more clients, posts or teammates?</p>
        <Link href="/#pricing" className={buttonVariants({ size: "sm" })}>See plans</Link>
      </div>
    );
  }

  const end = billing.currentEnd ? day(billing.currentEnd) : null;
  const renewing = !cancelled;

  function cancel() {
    startTransition(async () => {
      try {
        unwrap(await cancelAutoRenew());
        setCancelled(true);
        setConfirming(false);
        toast.success("Auto-renew is off");
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Couldn't cancel.");
      }
    });
  }

  return (
    <div className="mt-5 grid gap-3 border-t pt-5 text-sm">
      <p>
        <span className="font-medium">
          {billing.plan}, billed {billing.period === "annual" ? "yearly" : "monthly"} through Razorpay.
        </span>{" "}
        <span className="text-muted-foreground">
          {billing.status === "pending"
            ? "The last renewal didn't go through. Razorpay is retrying; update your payment method from Razorpay's email."
            : renewing
              ? end
                ? `Renews on ${end}.`
                : "Renews automatically."
              : end
                ? `Auto-renew is off. The plan ends on ${end}.`
                : "Auto-renew is off."}
        </span>
      </p>
      {canManage && renewing && (
        <div className="flex flex-wrap items-center gap-2">
          {confirming ? (
            <>
              <span className="text-muted-foreground">
                Stop renewing? You keep {billing.plan} until the end of the period you paid for, then move to Free.
              </span>
              <Button size="sm" variant="destructive" onClick={cancel} disabled={pending}>
                Stop auto-renew
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirming(false)} disabled={pending}>
                Keep it
              </Button>
            </>
          ) : (
            <Button size="sm" variant="outline" onClick={() => setConfirming(true)}>
              Cancel auto-renew
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
