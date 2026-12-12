import Link from "next/link";
import { format } from "date-fns";
import { ChevronRight } from "lucide-react";
import {
  AdminHeader,
  Ago,
  Empty,
  FilterTabs,
  Mono,
  Pager,
  Panel,
  qs,
  StatTile,
  Table,
  Td,
  Th,
} from "@/components/admin/admin-ui";
import { LiveVisitors } from "@/components/admin/live-visitors";
import {
  getAnalytics,
  getLiveVisits,
  rangeKeyOf,
  RANGES,
  scheduleAnalyticsCleanup,
  type BreakdownRow,
  type RangeKey,
  type Summary,
} from "@/lib/site-analytics/reports";
import { countryName, deviceLabel, duration, mediumLabel, sourceLabel } from "@/lib/site-analytics/labels";
import { cn } from "@/lib/utils";
import { zoned } from "@/lib/timezone";

export const metadata = { title: "Analytics" };

export default async function AdminAnalyticsPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; page?: string }>;
}) {
  const sp = await searchParams;
  const range = rangeKeyOf(sp.range);
  const [a, live] = await Promise.all([getAnalytics({ range, page: Number(sp.page) || 1 }), getLiveVisits()]);
  await scheduleAnalyticsCleanup();

  const link = (extra: Record<string, string | number | undefined>) =>
    qs("/admin/analytics", { range: range === "7d" ? undefined : range, ...extra });
  const versus = range === "today" ? "yesterday by this time" : `the ${RANGES[range].days} days before`;
  const spark = (values: number[], label: string) =>
    a.days.length > 1 ? { values, days: a.days, label } : undefined;

  return (
    <>
      <AdminHeader
        eyebrow="Platform"
        title="Analytics"
        description="Visits to Cue's public pages: the home page, pricing, help, sign-in and the policies. Tracking sets no cookies. Bots and people signed in to Cue aren't counted. Days are in India time."
        actions={
          <FilterTabs
            label="Date range"
            active={range}
            items={(Object.keys(RANGES) as RangeKey[]).map((key) => ({
              key,
              label: RANGES[key].label,
              href: qs("/admin/analytics", { range: key === "7d" ? undefined : key }),
            }))}
          />
        }
      />

      <Panel title="Live now" description="Anyone with a page open and active in the last 2 minutes." flush>
        <LiveVisitors initial={live} />
      </Panel>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatTile
          label="Visits"
          value={num(a.now.visits)}
          note={change(a.now, a.before, "visits", versus)}
          spark={spark(a.trend.visits, "Visits per day")}
        />
        <StatTile
          label="Unique visitors"
          value={num(a.now.visitors)}
          note={change(a.now, a.before, "visitors", versus)}
          spark={spark(a.trend.visitors, "Unique visitors per day")}
        />
        <StatTile
          label="Page views"
          value={num(a.now.pageviews)}
          note={change(a.now, a.before, "pageviews", versus)}
          spark={spark(a.trend.pageviews, "Page views per day")}
        />
        <StatTile
          label="Pages per visit"
          value={a.now.visits ? a.now.pagesPerVisit.toFixed(1) : "-"}
          note={change(a.now, a.before, "pagesPerVisit", versus)}
        />
        <StatTile
          label="Avg time per visit"
          value={a.now.visits ? duration(a.now.avgSeconds) : "-"}
          note={change(a.now, a.before, "avgSeconds", versus)}
        />
        <StatTile
          label="Bounce rate"
          value={a.now.bounceRate === null ? "-" : pct(a.now.bounceRate)}
          note={change(a.now, a.before, "bounceRate", versus)}
        />
      </div>

      <div className="grid gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Panel
          title="Visits by day"
          description={a.days.length > 1 ? `The last ${a.days.length} days, India time.` : "Pick 7 days or more to see each day."}
        >
          {a.days.length > 1 ? (
            <DayBars days={a.days} values={a.trend.visits} />
          ) : (
            <p className="text-muted-foreground text-sm">
              {num(a.now.visits)} {a.now.visits === 1 ? "visit" : "visits"} so far today.
            </p>
          )}
        </Panel>

        <Panel
          title="Funnel"
          description="How far visits got. The last two are accounts made in the same days, not traced to a visit: without cookies, a visit can't be linked to the account it became."
        >
          <Funnel
            steps={[
              { label: "Visits", value: a.funnel.visits },
              { label: "Saw the pricing page", value: a.funnel.pricing },
              { label: "Opened sign-in", value: a.funnel.login },
              { label: "New sign-ups", value: a.funnel.signups, accounts: true },
              { label: "New paid plans", value: a.funnel.paid, accounts: true },
            ]}
          />
        </Panel>
      </div>

      <div className="grid gap-6 xl:grid-cols-2">
        <Panel title="Sources" description="Where visits came from, on their first page." flush>
          <Breakdown
            rows={a.sources}
            head="Source"
            label={(r) => (
              <>
                {sourceLabel(r.label ?? "direct")}
                <span className="text-muted-foreground"> · {mediumLabel((r as BreakdownRow & { medium: string }).medium)}</span>
              </>
            )}
            empty="No visits in these days."
          />
        </Panel>
        <Panel title="Campaigns" description="Links tagged with utm_campaign." flush>
          <Breakdown
            rows={a.campaigns}
            head="Campaign"
            label={(r) => {
              const c = r as BreakdownRow & { source: string; medium: string };
              return (
                <>
                  {c.label}
                  <span className="text-muted-foreground">
                    {" "}
                    · {sourceLabel(c.source)} · {mediumLabel(c.medium)}
                  </span>
                </>
              );
            }}
            empty="No tagged links were used in these days."
          />
        </Panel>

        <Panel title="Top pages" description="Every page view, with the average engaged time on the page." flush>
          {a.topPages.length === 0 ? (
            <Empty>No page views in these days.</Empty>
          ) : (
            <Table className="min-w-[420px]">
              <thead>
                <tr>
                  <Th>Page</Th>
                  <Th className="text-right">Views</Th>
                  <Th className="text-right">Visits</Th>
                  <Th className="text-right">Avg time on page</Th>
                </tr>
              </thead>
              <tbody>
                {a.topPages.map((p) => (
                  <tr key={p.path}>
                    <Td>
                      <Mono>{p.path}</Mono>
                    </Td>
                    <Td className="text-right tabular-nums">{num(p.views)}</Td>
                    <Td className="text-right tabular-nums">{num(p.visits)}</Td>
                    <Td className="text-right tabular-nums">{duration(p.avgSeconds)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Panel>
        <Panel title="Landing pages" description="The first page of each visit." flush>
          <Breakdown rows={a.landing} head="Page" mono empty="No visits in these days." />
        </Panel>

        <Panel title="Exit pages" description="The last page of each visit." flush>
          <Breakdown rows={a.exits} head="Page" mono empty="No visits in these days." />
        </Panel>
        <Panel title="Referrers" description="The page a visitor came from, without its query." flush>
          <Breakdown rows={a.referrers} head="Page before" mono empty="No visits came from another site in these days." />
        </Panel>

        <Panel title="Devices" flush>
          <Breakdown rows={a.devices} head="Device" label={(r) => deviceLabel(r.label)} empty="No visits in these days." />
        </Panel>
        <Panel title="Countries" description="From the visitor's time zone, so a rough guide." flush>
          <Breakdown rows={a.countries} head="Country" label={(r) => countryName(r.label)} empty="No visits in these days." />
        </Panel>

        <Panel title="Browsers" flush>
          <Breakdown rows={a.browsers} head="Browser" label={(r) => r.label ?? "Unknown"} empty="No visits in these days." />
        </Panel>
        <Panel title="Operating systems" flush>
          <Breakdown rows={a.systems} head="System" label={(r) => r.label ?? "Unknown"} empty="No visits in these days." />
        </Panel>
      </div>

      <Panel title="Recent visits" description="Newest first. Open one to see its pages in order." flush>
        {a.recent.rows.length === 0 ? (
          <Empty>No visits in these days.</Empty>
        ) : (
          <>
            <Table>
              <thead>
                <tr>
                  <Th>Started</Th>
                  <Th>Pages</Th>
                  <Th className="text-right">Views</Th>
                  <Th className="text-right">Time</Th>
                  <Th>Source</Th>
                  <Th>Device</Th>
                  <Th>Country</Th>
                  <Th>
                    <span className="sr-only">Open</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {a.recent.rows.map((v) => (
                  <tr key={v.id} className="hover:bg-muted/30">
                    <Td>
                      <Ago date={v.startedAt} />
                    </Td>
                    <Td>
                      <Mono>{v.landingPath}</Mono>
                      {v.exitPath && v.exitPath !== v.landingPath && (
                        <span className="text-muted-foreground">
                          {" "}
                          → <Mono>{v.exitPath}</Mono>
                        </span>
                      )}
                    </Td>
                    <Td className="text-right tabular-nums">{v.pageviews}</Td>
                    <Td className="text-right tabular-nums">{duration(v.engagedSeconds)}</Td>
                    <Td>
                      {sourceLabel(v.source)}
                      {v.medium !== "direct" && <span className="text-muted-foreground"> · {mediumLabel(v.medium)}</span>}
                    </Td>
                    <Td>{deviceLabel(v.deviceType)}</Td>
                    <Td>{countryName(v.country)}</Td>
                    <Td className="text-right">
                      <Link
                        href={`/admin/analytics/visits/${v.id}`}
                        className="text-muted-foreground hover:text-foreground inline-flex items-center gap-0.5 text-xs whitespace-nowrap"
                      >
                        Open <ChevronRight className="size-3.5" aria-hidden />
                      </Link>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
            <Pager page={a.recent.page} total={a.recent.total} href={(page) => link({ page })} />
          </>
        )}
      </Panel>
    </>
  );
}

const num = (n: number) => n.toLocaleString("en-IN");
const pct = (share: number) => `${Math.round(share * 100)}%`;

/** The change on the period before, in words. Bounce rate moves in points, the rest in percent. */
function change(now: Summary, before: Summary, key: keyof Summary, versus: string): string {
  const a = now[key];
  const b = before[key];
  if (key === "bounceRate") {
    if (a === null || b === null) return before.visits ? `No visits to compare with ${versus}` : `Nothing ${versus} to compare`;
    const points = Math.round((a - b) * 100);
    return points === 0 ? `Same as ${versus}` : `${points > 0 ? "+" : "−"}${Math.abs(points)} points on ${versus}`;
  }
  const x = Number(a ?? 0);
  const y = Number(b ?? 0);
  if (!before.visits) return `Nothing ${versus} to compare`;
  if (y === 0) return x === 0 ? `Same as ${versus}` : `Up from none ${versus}`;
  const diff = Math.round(((x - y) / y) * 100);
  return diff === 0 ? `Same as ${versus}` : `${diff > 0 ? "+" : "−"}${Math.abs(diff)}% on ${versus}`;
}

/** Visits per day as bars, oldest on the left. Hover a bar for its day and count. */
function DayBars({ days, values }: { days: string[]; values: number[] }) {
  const max = Math.max(1, ...values);
  const total = values.reduce((s, v) => s + v, 0);
  // Day strings are already India days: format them as they are.
  const label = (iso: string) => format(new Date(`${iso}T00:00:00Z`), "d MMM", { in: zoned("UTC") });
  const ticks = [0, Math.floor((days.length - 1) / 2), days.length - 1];
  return (
    <figure>
      <div
        role="img"
        aria-label={`Visits per day: ${total} over ${days.length} days, ${label(days[0])} to ${label(days[days.length - 1])}, busiest day ${max}.`}
        className="relative flex h-52 items-end gap-[2px] border-b"
      >
        <span className="text-muted-foreground absolute top-0 left-0 font-mono text-[0.6875rem] tabular-nums">{max}</span>
        {values.map((v, i) => (
          <div key={days[i]} className="group flex h-full min-w-0 flex-1 items-end" title={`${label(days[i])}: ${v} ${v === 1 ? "visit" : "visits"}`}>
            <div
              className={cn("w-full rounded-t-[4px] transition-colors", v ? "bg-primary group-hover:bg-primary/80" : "bg-muted")}
              style={{ height: v ? `${Math.max(3, (v / max) * 100)}%` : 2 }}
            />
          </div>
        ))}
      </div>
      <figcaption className="text-muted-foreground mt-1.5 flex justify-between font-mono text-[0.6875rem]">
        {ticks.map((t, i) => (
          <span key={`${t}-${i}`}>{label(days[t])}</span>
        ))}
      </figcaption>
    </figure>
  );
}

function Funnel({ steps }: { steps: { label: string; value: number; accounts?: boolean }[] }) {
  const top = Math.max(1, steps[0]?.value ?? 0);
  return (
    <ol className="space-y-3">
      {steps.map((s, i) => (
        <li key={s.label} className={cn(s.accounts && i > 0 && !steps[i - 1].accounts && "border-t border-dashed pt-3")}>
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span>
              {s.label}
              {s.accounts && <span className="text-muted-foreground text-xs"> · accounts</span>}
            </span>
            <span className="font-mono tabular-nums">
              {num(s.value)}
              {!s.accounts && i > 0 && <span className="text-muted-foreground text-xs"> · {pct(s.value / top)}</span>}
            </span>
          </div>
          {/* Accounts get no bar: they aren't a share of these visits. */}
          {!s.accounts && (
            <div className="bg-muted mt-1.5 h-2 rounded-full" aria-hidden>
              <div
                className="bg-primary h-full rounded-full"
                style={{ width: `${Math.min(100, (s.value / top) * 100)}%`, minWidth: s.value ? 4 : 0 }}
              />
            </div>
          )}
        </li>
      ))}
    </ol>
  );
}

function Breakdown({
  rows,
  head,
  label,
  mono,
  empty,
}: {
  rows: BreakdownRow[];
  head: string;
  label?: (row: BreakdownRow) => React.ReactNode;
  mono?: boolean;
  empty: string;
}) {
  if (rows.length === 0) return <Empty>{empty}</Empty>;
  const total = rows.reduce((s, r) => s + r.visits, 0);
  return (
    <Table className="min-w-[420px]">
      <thead>
        <tr>
          <Th>{head}</Th>
          <Th className="text-right">Visits</Th>
          <Th className="text-right">Bounce rate</Th>
          <Th className="text-right">Avg time</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={`${r.label ?? ""}-${i}`}>
            <Td className="max-w-72">
              <div className="truncate">{label ? label(r) : mono ? <Mono>{r.label ?? "Unknown"}</Mono> : (r.label ?? "Unknown")}</div>
              {/* The share of these rows' visits, as a thin bar under the name. */}
              <div className="bg-primary/70 mt-1 h-0.5 rounded-full" style={{ width: `${(r.visits / total) * 100}%` }} aria-hidden />
            </Td>
            <Td className="text-right tabular-nums">{num(r.visits)}</Td>
            <Td className="text-right tabular-nums">{pct(r.bounced / r.visits)}</Td>
            <Td className="text-right tabular-nums">{duration(r.avgSeconds)}</Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
