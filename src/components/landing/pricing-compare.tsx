import { Check, Minus } from "lucide-react";
import type { PlanLimitsShown } from "@/components/landing/pricing-notes";
import { annualPerMonth, formatRupees, PRICING, type PlanPrices, type PricingPlan } from "@/lib/pricing";
import { cn } from "@/lib/utils";

// The full plan comparison on /pricing. Plans differ only in their limits
// (src/lib/plans.ts): every feature is on for every plan. Keep the feature
// rows in step with what the app really does, and the help centre's wording.

const PLANS = ["FREE", "PRO", "AGENCY"] as const;

type Cell = string | boolean;
type Row = { label: string; hint?: string; cells: Record<PricingPlan, Cell> };
type Group = { title: string; rows: Row[] };

const ALL: Record<PricingPlan, Cell> = { FREE: true, PRO: true, AGENCY: true };
const PAID: Record<PricingPlan, Cell> = { FREE: false, PRO: true, AGENCY: true };

function groups(limits: Record<PricingPlan, PlanLimitsShown>): Group[] {
  const each = (pick: (l: PlanLimitsShown) => string | number) =>
    Object.fromEntries(PLANS.map((p) => [p, String(pick(limits[p]))])) as Record<PricingPlan, Cell>;

  return [
    {
      title: "Plan limits",
      rows: [
        { label: "Clients", hint: "Brands you post for", cells: each((l) => l.clients) },
        { label: "Teammates", hint: "People in your workspace", cells: each((l) => l.members) },
        { label: "Posts a month", cells: each((l) => l.posts) },
        { label: "Media storage on Cue", cells: each((l) => l.media) },
        { label: "API keys", cells: each((l) => l.apiKeys) },
      ],
    },
    {
      title: "Publishing",
      rows: [
        { label: "LinkedIn Company Pages and personal profiles", cells: ALL },
        { label: "LinkedIn text, images, video, documents and polls", cells: ALL },
        { label: "Instagram photos, carousels and Reels", cells: ALL },
        { label: "YouTube video uploads", cells: ALL },
        { label: "A different caption for each network", cells: ALL },
        { label: "First comment on YouTube and Instagram", cells: ALL },
        { label: "Save as draft, schedule, or post now", cells: ALL },
      ],
    },
    {
      title: "Planning",
      rows: [
        { label: "Calendar by week or month, drag to reschedule", cells: ALL },
        { label: "Queue with tabs and search", cells: ALL },
        { label: "Unscheduled drawer for post ideas", cells: ALL },
        { label: "Dashboard of what needs attention", cells: ALL },
      ],
    },
    {
      title: "Team",
      rows: [
        { label: "Invite teammates by email", cells: ALL },
        { label: "Admin and Manager roles", cells: ALL },
        { label: "Approvals and notes on posts", cells: ALL },
      ],
    },
    {
      title: "Engagement",
      rows: [
        { label: "Instagram comment-to-DM automations", cells: ALL },
        { label: "Reply Desk: Instagram and YouTube comments in one inbox", cells: ALL },
        { label: "Link-in-bio page for each client, with click counts", cells: ALL },
        { label: "AI help with replies and DM wording", cells: ALL },
      ],
    },
    {
      title: "Developers",
      rows: [
        { label: "Cue API", cells: ALL },
        { label: "Claude and ChatGPT connector", cells: ALL },
      ],
    },
    {
      title: "Billing",
      rows: [
        { label: "Pay monthly, or yearly and save 20%", cells: PAID },
        { label: "Pay by UPI or card through Razorpay", cells: PAID },
        { label: "Turn off auto-renew any time in Settings", cells: PAID },
      ],
    },
  ];
}

function CellValue({ value, plan }: { value: Cell; plan: PricingPlan }) {
  if (value === true) {
    return (
      <>
        <Check aria-hidden className="mx-auto size-5 text-[#1e9e72]" strokeWidth={2.5} />
        <span className="sr-only">Included in {PRICING[plan].name}</span>
      </>
    );
  }
  if (value === false) {
    return (
      <>
        <Minus aria-hidden className="text-muted-foreground/50 mx-auto size-4" />
        <span className="sr-only">Not in {PRICING[plan].name}</span>
      </>
    );
  }
  return <span className="font-display text-lg font-bold tracking-[-0.02em] tabular-nums">{value}</span>;
}

export function PricingCompare({
  limits,
  prices,
}: {
  limits: Record<PricingPlan, PlanLimitsShown>;
  prices: PlanPrices;
}) {
  return (
    <div className="mx-auto max-w-[1080px]">
      <p className="text-muted-foreground mb-2 text-right text-xs font-medium lg:hidden">Swipe to see all plans</p>
      {/* Scrolls sideways on small screens, with the feature names pinned on the
          left; on wide screens the plan names stay pinned at the top instead. */}
      <div className="relative -mx-5 overflow-x-auto px-5 sm:mx-0 sm:px-0 lg:overflow-visible">
        <table className="w-full min-w-[600px] border-separate border-spacing-0 text-left">
          <caption className="sr-only">Compare Cue plans</caption>
          <colgroup>
            <col className="w-[36%] lg:w-[40%]" />
            <col className="w-[20%]" />
            <col className="w-[20%]" />
            <col className="w-[20%]" />
          </colgroup>
          <thead>
            <tr>
              <th scope="col" className="sticky left-0 z-20 bg-[#fff8f2] py-5 pr-3 align-bottom lg:top-16 dark:bg-[#0d0c13]">
                <span className="text-muted-foreground text-sm font-medium">Prices per workspace</span>
              </th>
              {PLANS.map((plan) => (
                <th
                  key={plan}
                  scope="col"
                  className={cn(
                    "bg-[#fff8f2] px-3 py-5 text-center align-bottom lg:sticky lg:top-16 lg:z-10 dark:bg-[#0d0c13]",
                  )}
                >
                  <span
                    className={cn(
                      "font-display block text-2xl font-extrabold tracking-[-0.03em]",
                      plan === "PRO" && "text-[#5a48f0] dark:text-[#a397ff]",
                    )}
                  >
                    {PRICING[plan].name}
                  </span>
                  <span className="mt-1 block text-sm font-semibold tabular-nums">
                    {plan === "FREE" ? "₹0" : `${formatRupees(prices[plan])} / month`}
                  </span>
                  <span className="text-muted-foreground mt-0.5 block min-h-4 text-xs font-medium tabular-nums">
                    {plan === "FREE" ? "forever" : `or ${formatRupees(annualPerMonth(prices[plan]))} / month yearly`}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          {groups(limits).map((group) => (
            <tbody key={group.title}>
              <tr>
                <th
                  scope="colgroup"
                  colSpan={4}
                  className="border-foreground/85 border-b-2 pt-10 pb-3 text-xs font-bold tracking-[0.1em] uppercase"
                >
                  <span className="sticky left-0">{group.title}</span>
                </th>
              </tr>
              {group.rows.map((row) => (
                <tr key={row.label} className="hover:bg-foreground/[0.025] transition-colors">
                  <th scope="row" className="border-foreground/10 sticky left-0 z-[1] border-b bg-[#fff8f2] py-4 pr-4 text-[15px] font-medium lg:static dark:bg-[#0d0c13]">
                    {row.label}
                    {row.hint && (
                      <span className="text-muted-foreground block text-[13px] font-normal">{row.hint}</span>
                    )}
                  </th>
                  {PLANS.map((plan) => (
                    <td
                      key={plan}
                      className={cn(
                        "border-foreground/10 border-b px-3 py-4 text-center",
                        plan === "PRO" && "bg-[#6e5dff]/[0.05] dark:bg-[#8f80ff]/[0.07]",
                      )}
                    >
                      <CellValue value={row.cells[plan]} plan={plan} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          ))}
        </table>
      </div>
    </div>
  );
}
