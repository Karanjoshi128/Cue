import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { AdminHeader, Mono, Panel, When } from "@/components/admin/admin-ui";
import { getSiteVisit } from "@/lib/site-analytics/reports";
import { countryName, deviceLabel, duration, mediumLabel, sourceLabel } from "@/lib/site-analytics/labels";

export const metadata = { title: "Visit" };

export default async function AdminSiteVisitPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const v = await getSiteVisit(id);
  const start = v.startedAt.getTime();

  const facts: [string, React.ReactNode][] = [
    ["Source", <>{sourceLabel(v.source)} · {mediumLabel(v.medium)}</>],
    ["Campaign", v.campaign ?? "None"],
    ["Came from", v.referrer ? <Mono>{v.referrer}</Mono> : "No page before (typed, bookmarked or an app)"],
    ["Device", [deviceLabel(v.deviceType), v.os, v.browser].filter(Boolean).join(" · ")],
    ["Country", v.country ? <>{countryName(v.country)} <span className="text-muted-foreground">(from the time zone)</span></> : "Unknown"],
    ["Language", v.language ?? "Unknown"],
    ["Started", <When key="s" date={v.startedAt} pattern="d MMM yyyy, HH:mm:ss" />],
    ["Last seen", <When key="l" date={v.lastSeenAt} pattern="d MMM yyyy, HH:mm:ss" />],
    ["Engaged time", duration(v.engagedSeconds)],
  ];

  return (
    <>
      <Link
        href="/admin/analytics"
        className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-sm"
      >
        <ArrowLeft className="size-3.5" aria-hidden /> Analytics
      </Link>
      <AdminHeader
        eyebrow="Analytics"
        title="One visit"
        description={`${v.pageviews} ${v.pageviews === 1 ? "page" : "pages"}, ${duration(v.engagedSeconds)} of engaged time. A visit is one browser tab, until it closes or sits idle for 30 minutes; nothing links it to other visits.`}
      />

      <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <Panel title="About this visit">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2.5 text-sm">
            {facts.map(([term, value]) => (
              <div key={term} className="contents">
                <dt className="text-muted-foreground">{term}</dt>
                <dd className="min-w-0 break-words">{value}</dd>
              </div>
            ))}
          </dl>
        </Panel>

        <Panel title="Pages, in order" description="Time on each page counts only while the tab was in view and in use." flush>
          <ol className="divide-y">
            {v.pageViews.map((p, i) => (
              <li key={p.id} className="flex items-start gap-3 px-4 py-3 text-sm sm:px-5">
                <span className="bg-muted/60 text-muted-foreground mt-0.5 grid size-6 shrink-0 place-items-center rounded-full font-mono text-[0.6875rem]">
                  {i + 1}
                </span>
                <div className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                  <Mono className="min-w-0 truncate text-sm">{p.path}</Mono>
                  <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                    {duration(p.seconds)} on the page · at +{duration((p.createdAt.getTime() - start) / 1000)}
                  </span>
                </div>
              </li>
            ))}
          </ol>
        </Panel>
      </div>
    </>
  );
}
