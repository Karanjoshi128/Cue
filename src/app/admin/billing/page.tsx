import Link from "next/link";
import { Download, ExternalLink } from "lucide-react";
import {
  getBillingPage,
  isSubscriptionGroup,
  listSubscriptions,
  razorpaySubscriptionUrl,
  subscriptionStatus,
  SUBSCRIPTION_GROUPS,
} from "@/lib/admin-billing";
import { PLANS } from "@/lib/plans";
import { formatRupees } from "@/lib/pricing";
import {
  AdminHeader,
  Ago,
  Empty,
  FilterTabs,
  Mono,
  Pager,
  Panel,
  Pill,
  qs,
  SearchForm,
  StatTile,
  Table,
  Td,
  Th,
  When,
} from "@/components/admin/admin-ui";

export const metadata = { title: "Billing" };

const PERIOD = { monthly: "Monthly", annual: "Yearly" } as Record<string, string>;
const PER = { monthly: "/month", annual: "/year" } as Record<string, string>;

/** Paise to rupees on screen. Monthly values of yearly plans can have paise; whole rupees are enough here. */
const rupees = (paise: number) => formatRupees(paise / 100);

/** A big rupee figure, a size down on phones so lakhs fit a half-width tile. */
function Big({ paise }: { paise: number }) {
  return <span className="text-[1.375rem] sm:text-[1.75rem]">{rupees(paise)}</span>;
}

function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function WorkspaceLink({ workspace }: { workspace: { id: string; name: string } }) {
  return (
    <Link href={`/admin/workspaces/${workspace.id}`} className="font-medium underline-offset-4 hover:underline">
      {workspace.name}
    </Link>
  );
}

function RazorpayLink({ id }: { id: string }) {
  return (
    <a
      href={razorpaySubscriptionUrl(id)}
      target="_blank"
      rel="noreferrer"
      className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 underline-offset-4 hover:underline"
      title="Open in the Razorpay dashboard"
    >
      <Mono>{id}</Mono>
      <ExternalLink className="size-3" aria-hidden />
    </a>
  );
}

export default async function AdminBillingPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string; q?: string; page?: string }>;
}) {
  const sp = await searchParams;
  const tab = isSubscriptionGroup(sp.tab) ? sp.tab : "all";
  const [b, list] = await Promise.all([
    getBillingPage(),
    listSubscriptions({ group: tab, q: sp.q, page: Number(sp.page) || 1 }),
  ]);
  const link = (extra: Record<string, string | number | undefined>) =>
    qs("/admin/billing", { tab: tab === "all" ? undefined : tab, q: sp.q, ...extra });

  return (
    <>
      <AdminHeader
        eyebrow="Revenue"
        title="Billing"
        description="Paid plans bought through Razorpay: what they bring in each month, who might stop paying, and checkouts that didn't finish. Amounts are what each subscription is charged, before Razorpay's fees and GST."
        actions={
          <a
            href={qs("/admin/export/subscriptions", { tab: tab === "all" ? undefined : tab, q: sp.q })}
            className="bg-card hover:bg-accent inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-sm"
          >
            <Download className="size-3.5" aria-hidden /> Export CSV
          </a>
        }
      />

      {/* Three across at most: rupee amounts are wide. */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
        <StatTile
          label="MRR"
          value={<Big paise={b.mrrPaise} />}
          note={b.endingPaise > 0 ? `${rupees(b.endingPaise)} ending` : "None set to end"}
          href="#ending"
        />
        <StatTile label="ARR" value={<Big paise={b.arrPaise} />} note="MRR × 12" />
        <StatTile
          label="Paying workspaces"
          value={b.payingWorkspaces}
          note={plural(b.payingSubscriptions, "subscription")}
          href={link({ tab: "paying", page: undefined })}
        />
        <StatTile
          label="New this month"
          value={b.newThisMonth.count}
          note={`+${rupees(b.newThisMonth.mrrPaise)} MRR`}
          tone={b.newThisMonth.count ? "good" : undefined}
        />
        <StatTile
          label="Churned this month"
          value={b.churned.count}
          note={b.churned.count ? `−${rupees(b.churned.mrrPaise)} MRR` : "No paying customer left"}
          tone={b.churned.count ? "bad" : undefined}
          href={link({ tab: "ended", page: undefined })}
        />
        <StatTile
          label="At risk"
          value={b.atRisk.length}
          note={b.atRisk.length ? "Renewals retrying or failed" : "Every renewal went through"}
          tone={b.atRisk.length ? "warn" : "good"}
          href="#at-risk"
        />
      </div>
      <p className="text-muted-foreground -mt-3 text-xs">
        &ldquo;This month&rdquo; starts on the 1st in India (IST). A yearly plan counts a twelfth of its price towards MRR.
      </p>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <Panel title="Plan mix" description="Subscriptions paying now." flush>
          <Table className="min-w-[420px]">
            <thead>
              <tr>
                <Th>Plan</Th>
                <Th>Billing</Th>
                <Th className="text-right">Subscriptions</Th>
                <Th className="text-right">MRR</Th>
              </tr>
            </thead>
            <tbody>
              {b.mix.map((m) => (
                <tr key={`${m.plan}-${m.period}`}>
                  <Td className="font-medium">{PLANS[m.plan].label}</Td>
                  <Td>{PERIOD[m.period]}</Td>
                  <Td className="text-right font-mono tabular-nums">{m.count}</Td>
                  <Td className="text-right font-mono tabular-nums">{rupees(m.mrrPaise)}</Td>
                </tr>
              ))}
              <tr>
                <Td className="font-medium">Total</Td>
                <Td />
                <Td className="text-right font-mono font-medium tabular-nums">{b.mix.reduce((t, m) => t + m.count, 0)}</Td>
                <Td className="text-right font-mono font-medium tabular-nums">{rupees(b.mix.reduce((t, m) => t + m.mrrPaise, 0))}</Td>
              </tr>
            </tbody>
          </Table>
        </Panel>

        <Panel
          id="at-risk"
          title="At risk"
          description="Razorpay is retrying a renewal, or gave up in the last 30 days. Worth a message before the plan drops to Free."
          flush
        >
          {b.atRisk.length === 0 ? (
            <Empty>No renewals are failing.</Empty>
          ) : (
            <ul className="divide-y">
              {b.atRisk.map((s) => {
                const st = subscriptionStatus(s.status);
                return (
                  <li key={s.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3 text-sm sm:px-5">
                    <div className="min-w-0">
                      <WorkspaceLink workspace={s.workspace} />
                      <div className="text-muted-foreground text-xs">
                        {PLANS[s.plan].label} {PERIOD[s.period]?.toLowerCase()} · {s.createdByEmail}
                      </div>
                    </div>
                    <div className="flex items-center gap-3">
                      <span className="text-muted-foreground text-xs">
                        since <Ago date={s.updatedAt} />
                      </span>
                      <Pill tone={st.tone}>{st.label}</Pill>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>

        <Panel
          id="ending"
          title="Ending"
          description="Auto-renew is off: these stop at the end of the period already paid for."
          flush
        >
          {b.ending.length === 0 ? (
            <Empty>Nobody has turned off auto-renew.</Empty>
          ) : (
            <ul className="divide-y">
              {b.ending.map((s) => (
                <li key={s.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3 text-sm sm:px-5">
                  <div className="min-w-0">
                    <WorkspaceLink workspace={s.workspace} />
                    <div className="text-muted-foreground text-xs">
                      {PLANS[s.plan].label} {PERIOD[s.period]?.toLowerCase()}
                      {s.cyclePaise !== null && <> · {rupees(s.cyclePaise)}{PER[s.period]}</>}
                    </div>
                  </div>
                  <span className="text-xs">
                    {s.currentEnd ? (
                      <>
                        Ends <When date={s.currentEnd} pattern="d MMM yyyy" />
                      </>
                    ) : (
                      <span className="text-muted-foreground">End date not known yet</span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel
          title="Abandoned checkouts"
          description="Someone not signed in started paying in the last 30 days and didn't finish. A short, friendly follow-up often helps."
          flush
        >
          {b.abandoned.length === 0 ? (
            <Empty>No unfinished checkouts in the last 30 days.</Empty>
          ) : (
            <ul className="divide-y">
              {b.abandoned.map((c) => (
                <li key={c.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3 text-sm sm:px-5">
                  <div className="min-w-0">
                    <a href={`mailto:${c.email}`} className="font-medium break-all underline-offset-4 hover:underline">
                      {c.email}
                    </a>
                    <div className="text-muted-foreground text-xs">
                      {PLANS[c.plan].label} {PERIOD[c.period]?.toLowerCase()} · for &ldquo;{c.workspaceName}&rdquo;
                    </div>
                  </div>
                  <span className="text-muted-foreground text-xs">
                    <Ago date={c.createdAt} />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      <div id="subscriptions" className="flex scroll-mt-24 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <FilterTabs
          label="Subscription status"
          active={tab}
          items={SUBSCRIPTION_GROUPS.map((g) => ({
            key: g.key,
            label: g.label,
            href: qs("/admin/billing", { tab: g.key === "all" ? undefined : g.key, q: sp.q }),
            count: list.counts[g.key],
          }))}
        />
        <SearchForm placeholder="Search workspace, email or Razorpay id" q={sp.q} hidden={{ tab: tab === "all" ? undefined : tab }} />
      </div>
      <Panel title="All subscriptions" description="Newest first. Each one opens in Razorpay's dashboard from its id." flush>
        {list.rows.length === 0 ? (
          <Empty clearHref={sp.q || tab !== "all" ? "/admin/billing" : undefined}>No subscriptions match.</Empty>
        ) : (
          <Table className="min-w-[1040px]">
            <thead>
              <tr>
                <Th>Workspace</Th>
                <Th>Plan</Th>
                <Th className="text-right">Amount</Th>
                <Th>Status</Th>
                <Th>Paid until</Th>
                <Th>Started by</Th>
                <Th>Created</Th>
              </tr>
            </thead>
            <tbody>
              {list.rows.map((s) => {
                const st = subscriptionStatus(s.status);
                return (
                  <tr key={s.id}>
                    <Td>
                      <WorkspaceLink workspace={s.workspace} />
                      <div className="mt-0.5">
                        <RazorpayLink id={s.razorpaySubscriptionId} />
                      </div>
                    </Td>
                    <Td>
                      {PLANS[s.plan].label}
                      <div className="text-muted-foreground text-xs">{PERIOD[s.period] ?? s.period}</div>
                    </Td>
                    <Td className="text-right font-mono whitespace-nowrap tabular-nums">
                      {s.cyclePaise === null ? (
                        "-"
                      ) : (
                        <>
                          {rupees(s.cyclePaise)}
                          <span className="text-muted-foreground text-xs">{PER[s.period]}</span>
                        </>
                      )}
                    </Td>
                    <Td>
                      <div className="flex flex-col items-start gap-1">
                        <Pill tone={st.tone}>{st.label}</Pill>
                        {s.cancelAtPeriodEnd && <span className="text-muted-foreground text-xs">Auto-renew off</span>}
                      </div>
                    </Td>
                    <Td className="text-xs">
                      {s.currentEnd ? <When date={s.currentEnd} pattern="d MMM yyyy" /> : <span className="text-muted-foreground">-</span>}
                    </Td>
                    <Td className="text-xs break-all">{s.createdByEmail}</Td>
                    <Td className="text-xs">
                      <When date={s.createdAt} pattern="d MMM yyyy" />
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        )}
        <Pager page={list.page} total={list.total} href={(page) => link({ page })} />
      </Panel>
    </>
  );
}
