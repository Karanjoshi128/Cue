import { getPricingPage } from "@/lib/admin-data";
import { PlanPriceTable } from "@/components/admin/plan-price-table";
import { AdminHeader, Ago, Mono, Panel, Pill, Table, Td, Th } from "@/components/admin/admin-ui";
import { cycleRupees, formatRupees, PRICING, type BillingPeriod, type PaidPricingPlan } from "@/lib/pricing";

export const metadata = { title: "Pricing" };

export default async function AdminPricingPage() {
  const { prices, lastChange, refs, paymentsOn } = await getPricingPage();
  return (
    <>
      <AdminHeader
        eyebrow="Controls"
        title="Pricing"
        description="The monthly price of each plan. The annual price is worked out from it (20% off). A change shows on trycue.space and applies to new checkouts at once; customers already subscribed keep the price they signed up at."
      />
      <Panel title="Plan prices" description="Type a monthly price in whole rupees, then save. Free stays free.">
        <PlanPriceTable live={prices} paymentsOn={paymentsOn} />
        {lastChange && (
          <p className="text-muted-foreground mt-4 text-xs">
            Last changed by {lastChange.actorEmail} <Ago date={lastChange.createdAt} />.
          </p>
        )}
      </Panel>
      <Panel
        title="Razorpay plans made for prices"
        description="Razorpay can't change a plan's price, so each new price gets its own plan. Going back to a price reuses its plan."
        flush
      >
        {refs.length === 0 ? (
          <p className="text-muted-foreground px-4 py-4 text-sm sm:px-5">None yet. The standard prices use the plans set on the server.</p>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Plan</Th>
                <Th>Billing</Th>
                <Th>Charged each cycle</Th>
                <Th>Razorpay plan</Th>
                <Th>Made</Th>
              </tr>
            </thead>
            <tbody>
              {refs.map((r) => (
                <tr key={r.razorpayPlanId}>
                  <Td>{PRICING[r.plan as PaidPricingPlan]?.name ?? r.plan}</Td>
                  <Td>{r.period === "annual" ? "Yearly" : "Monthly"}</Td>
                  <Td className="tabular-nums">
                    {formatRupees(r.amountPaise / 100)}
                    {r.amountPaise === cycleRupees(prices, r.plan as PaidPricingPlan, r.period as BillingPeriod) * 100 && (
                      <Pill tone="good" className="ml-2">
                        Live
                      </Pill>
                    )}
                  </Td>
                  <Td>
                    <Mono>{r.razorpayPlanId}</Mono>
                  </Td>
                  <Td>
                    <Ago date={r.createdAt} />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>
    </>
  );
}
