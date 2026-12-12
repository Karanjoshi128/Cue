"use client";

import { useState } from "react";
import { Loader2, RotateCcw } from "lucide-react";
import { setPlanPrices } from "@/lib/admin-actions";
import { useRun } from "@/components/admin/admin-controls";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  annualPerMonth,
  formatRupees,
  MAX_MONTHLY_PRICE,
  PRICING,
  STANDARD_PRICES,
  type PaidPricingPlan,
  type PlanPrices,
} from "@/lib/pricing";
import { cn } from "@/lib/utils";

const PAID: PaidPricingPlan[] = ["PRO", "AGENCY"];
const TH =
  "text-muted-foreground border-b px-3 py-2.5 text-left text-[0.6875rem] font-medium tracking-wider whitespace-nowrap uppercase first:pl-0";
const TD = "border-b px-3 py-3 align-middle first:pl-0 tabular-nums";

/** A whole number of rupees from 1 to the maximum, or null. */
function parsePrice(text: string): number | null {
  const clean = text.replace(/[₹,\s]/g, "");
  if (!/^\d+$/.test(clean)) return null;
  const n = Number(clean);
  return n >= 1 && n <= MAX_MONTHLY_PRICE ? n : null;
}

/** Monthly prices to type in; the annual columns follow and can't be edited. */
export function PlanPriceTable({ live, paymentsOn }: { live: PlanPrices; paymentsOn: boolean }) {
  const { pending, run } = useRun();
  const [draft, setDraft] = useState<Record<PaidPricingPlan, string>>({
    PRO: String(live.PRO),
    AGENCY: String(live.AGENCY),
  });
  const [confirming, setConfirming] = useState(false);

  const parsed = { PRO: parsePrice(draft.PRO), AGENCY: parsePrice(draft.AGENCY) };
  const valid = parsed.PRO !== null && parsed.AGENCY !== null;
  const next = valid ? (parsed as PlanPrices) : null;
  const changes = next ? PAID.filter((plan) => next[plan] !== live[plan]) : [];
  const offStandard = PAID.some((plan) => live[plan] !== STANDARD_PRICES[plan]);

  function save(prices: PlanPrices) {
    run(() => setPlanPrices(prices), () => setConfirming(false));
  }

  return (
    <>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] border-collapse text-sm">
          <thead>
            <tr>
              <th scope="col" className={TH}>Plan</th>
              <th scope="col" className={TH}>Monthly</th>
              <th scope="col" className={TH}>Annual, per month</th>
              <th scope="col" className={TH}>Annual, billed yearly</th>
              <th scope="col" className={TH}>Standard monthly</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className={cn(TD, "font-medium")}>{PRICING.FREE.name}</td>
              <td className={TD}>
                {formatRupees(0)} <span className="text-muted-foreground text-xs">always free</span>
              </td>
              <td className={TD}>{formatRupees(0)}</td>
              <td className={TD}>{formatRupees(0)}</td>
              <td className={cn(TD, "text-muted-foreground")}>{formatRupees(0)}</td>
            </tr>
            {PAID.map((plan) => {
              const value = parsed[plan];
              const id = `price-${plan}`;
              return (
                <tr key={plan}>
                  <td className={cn(TD, "font-medium")}>
                    <label htmlFor={id}>{PRICING[plan].name}</label>
                  </td>
                  <td className={TD}>
                    <div className="relative w-36">
                      <span className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 -translate-y-1/2">
                        ₹
                      </span>
                      <Input
                        id={id}
                        inputMode="numeric"
                        autoComplete="off"
                        value={draft[plan]}
                        aria-invalid={value === null}
                        aria-describedby={value === null ? `${id}-error` : undefined}
                        disabled={pending}
                        onChange={(e) => setDraft((d) => ({ ...d, [plan]: e.target.value }))}
                        className="pl-7 tabular-nums"
                      />
                    </div>
                    {value === null && (
                      <p id={`${id}-error`} className="text-destructive mt-1 text-xs">
                        Whole rupees, ₹1 to {formatRupees(MAX_MONTHLY_PRICE)}.
                      </p>
                    )}
                  </td>
                  <td className={TD} aria-live="polite">
                    {value === null ? "—" : formatRupees(annualPerMonth(value))}
                  </td>
                  <td className={TD} aria-live="polite">
                    {value === null ? "—" : formatRupees(annualPerMonth(value) * 12)}
                  </td>
                  <td className={cn(TD, "text-muted-foreground")}>{formatRupees(STANDARD_PRICES[plan])}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button disabled={pending || !valid || changes.length === 0} onClick={() => setConfirming(true)}>
          Save prices
        </Button>
        {changes.length > 0 && (
          <Button
            variant="ghost"
            disabled={pending}
            onClick={() => setDraft({ PRO: String(live.PRO), AGENCY: String(live.AGENCY) })}
          >
            Undo edits
          </Button>
        )}
        {offStandard && (
          <Button
            variant="outline"
            disabled={pending}
            onClick={() => setDraft({ PRO: String(STANDARD_PRICES.PRO), AGENCY: String(STANDARD_PRICES.AGENCY) })}
          >
            <RotateCcw aria-hidden /> Back to standard prices
          </Button>
        )}
      </div>
      {!paymentsOn && (
        <p className="text-muted-foreground mt-3 text-xs">
          Online payment isn&apos;t set up on this server, so saving changes only the prices shown.
        </p>
      )}

      <Dialog open={confirming && !!next} onOpenChange={(o) => !pending && !o && setConfirming(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Change the live prices?</DialogTitle>
            <DialogDescription>
              trycue.space shows the new prices at once and new checkouts pay them. Customers already subscribed keep
              the price they signed up at.
            </DialogDescription>
          </DialogHeader>
          {next && (
            <ul className="space-y-1.5 text-sm">
              {changes.map((plan) => (
                <li key={plan}>
                  <span className="font-medium">{PRICING[plan].name}</span>: {formatRupees(live[plan])} to{" "}
                  <span className="font-medium">{formatRupees(next[plan])}</span> a month (
                  {formatRupees(annualPerMonth(next[plan]) * 12)} a year)
                </li>
              ))}
            </ul>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirming(false)} disabled={pending}>
              Cancel
            </Button>
            <Button disabled={pending || !next} onClick={() => next && save(next)}>
              {pending && <Loader2 className="animate-spin" />}
              Make it live
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
