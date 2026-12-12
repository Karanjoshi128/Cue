import Link from "next/link";
import { getAdminOverview } from "@/lib/admin-data";
import { countAtRiskSubscriptions } from "@/lib/admin-billing";
import { PlatformIcon } from "@/components/post-bits";
import { ChevronRight } from "lucide-react";
import {
  AdminHeader,
  Ago,
  AuditLine,
  Empty,
  Panel,
  Pill,
  StatTile,
  Table,
  Td,
  Th,
  ToneIcon,
} from "@/components/admin/admin-ui";

export const metadata = { title: "Overview" };

const PLATFORM_LABELS = { LINKEDIN: "LinkedIn", INSTAGRAM: "Instagram", YOUTUBE: "YouTube" } as const;

export default async function AdminOverviewPage() {
  const [o, atRiskSubscriptions] = await Promise.all([getAdminOverview(), countAtRiskSubscriptions()]);
  const hb = o.publisher.heartbeat;
  const stale = o.publisher.stale;
  const backlog = o.publisher.stuck > 0 || o.publisher.overdue > 0;
  const publisherTone = o.publisher.paused
    ? "bad"
    : !hb
      ? "warn"
      : !hb.ok || stale
        ? "bad"
        : backlog
          ? "warn"
          : "good";

  // The work queue: what someone should look at now, each linking to the fix.
  const attention: { tone: "warn" | "bad"; text: string; href: string }[] = [];
  if (o.publisher.paused) attention.push({ tone: "bad", text: "Publishing is paused for every workspace", href: "/admin/platform" });
  else if (hb && (!hb.ok || stale))
    attention.push({ tone: "bad", text: !hb.ok ? "The publisher's last run failed" : "The publisher hasn't run for over 15 minutes", href: "/admin/platform" });
  if (o.posts.failed24) attention.push({ tone: "bad", text: `${plural(o.posts.failed24, "post")} failed in the last 24 hours`, href: "/admin/posts?tab=failed" });
  if (o.publisher.stuck) attention.push({ tone: "bad", text: `${plural(o.publisher.stuck, "post")} stuck mid-publish`, href: "/admin/posts?tab=stuck" });
  if (o.publisher.overdue) attention.push({ tone: "warn", text: `${plural(o.publisher.overdue, "post")} overdue and not picked up`, href: "/admin/posts?tab=overdue" });
  if (o.attention.accounts)
    attention.push({ tone: "warn", text: `${plural(o.attention.accounts, "connected account")} expired, expiring or needing a reconnect`, href: "/admin/accounts?filter=attention" });
  if (o.attention.retentionFailing)
    attention.push({ tone: "warn", text: `${plural(o.attention.retentionFailing, "video")} the clean-up couldn't delete`, href: "/admin/platform" });
  // Paying customers whose renewal is being retried or has failed: worth a nudge before they drop to Free.
  if (atRiskSubscriptions)
    attention.push({ tone: "warn", text: `${plural(atRiskSubscriptions, "subscription")} with a failing renewal`, href: "/admin/billing?tab=at-risk" });

  return (
    <>
      <AdminHeader
        eyebrow="Platform"
        title="Overview"
        description="Everything across every workspace, at a glance."
      />

      <Panel
        title="Needs attention"
        actions={attention.length === 0 ? <Pill tone="good">All clear</Pill> : <Pill tone="warn">{attention.length} to check</Pill>}
        flush
      >
        {attention.length === 0 ? (
          <p className="text-muted-foreground px-4 py-4 text-sm sm:px-5">
            Publishing is running, nothing is stuck or overdue, and every connected account is healthy.
          </p>
        ) : (
          <ul className="divide-y">
            {attention.map((a) => (
              <li key={a.text}>
                <Link
                  href={a.href}
                  className="hover:bg-muted/40 flex items-center gap-3 px-4 py-3 text-sm transition-colors sm:px-5"
                >
                  <ToneIcon tone={a.tone} className="size-4" />
                  <span className="flex-1">{a.text}</span>
                  <ChevronRight className="text-muted-foreground size-4" aria-hidden />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatTile
          label="Workspaces"
          value={o.totals.workspaces}
          note={o.totals.suspended ? `${o.totals.suspended} suspended` : "None suspended"}
          href="/admin/workspaces"
        />
        <StatTile
          label="Users"
          value={o.totals.users}
          note={o.totals.banned ? `${o.totals.banned} banned` : "None banned"}
          href="/admin/users"
        />
        <StatTile label="Clients" value={o.totals.clients} />
        <StatTile label="Connected accounts" value={o.totals.accounts} href="/admin/accounts" />
        <StatTile
          label="New workspaces"
          value={o.signups.workspaces}
          note={<>Last 7 days · {trend(o.signups.workspaces, o.signups.prevWorkspaces)}</>}
          href="/admin/workspaces"
          spark={{ values: o.trend.workspaces, days: o.trend.days, label: "New workspaces per day" }}
        />
        <StatTile
          label="New users"
          value={o.signups.users}
          note={<>Last 7 days · {trend(o.signups.users, o.signups.prevUsers)}</>}
          href="/admin/users"
          spark={{ values: o.trend.users, days: o.trend.days, label: "New users per day" }}
        />
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <StatTile
          label="Published"
          value={o.posts.published24}
          note="Last 24 hours"
          tone="good"
          spark={{ values: o.trend.published, days: o.trend.days, label: "Posts published per day" }}
        />
        <StatTile
          label="Failed"
          value={o.posts.failed24}
          note="Due in the last 24 hours"
          tone={o.posts.failed24 ? "bad" : "good"}
          href="/admin/posts?tab=failed"
          spark={{ values: o.trend.failed, days: o.trend.days, label: "Posts failed per day" }}
        />
        <StatTile label="Scheduled" value={o.posts.upcoming24} note="Next 24 hours" href="/admin/posts?tab=upcoming" />
      </div>

      <Panel
        title="Publisher"
        description="A timer on Cue's server calls the publisher every 5 minutes."
        actions={
          <Pill tone={publisherTone}>
            {o.publisher.paused
              ? "Paused"
              : !hb
                ? "No runs recorded yet"
                : !hb.ok
                  ? "Last run failed"
                  : stale
                    ? "Not running"
                    : backlog
                      ? "Running, with a backlog"
                      : "Running"}
          </Pill>
        }
      >
        <dl className="grid gap-4 text-sm sm:grid-cols-4">
          <div>
            <dt className="text-muted-foreground text-xs">Last run</dt>
            <dd className="mt-1 font-medium">{hb ? <Ago date={hb.lastRunAt} /> : "Never"}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground text-xs">Last result</dt>
            <dd className="mt-1 font-medium">
              {!hb
                ? "-"
                : hb.ok
                  ? summaryText(hb.summary)
                  : <span className="text-destructive">{hb.error ?? "Failed"}</span>}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground text-xs">Overdue</dt>
            <dd className="mt-1 font-medium">
              <Link className="decoration-border underline underline-offset-4 hover:decoration-current" href="/admin/posts?tab=overdue">
                {o.publisher.overdue} should have gone out
              </Link>
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground text-xs">Stuck mid-publish</dt>
            <dd className="mt-1 font-medium">
              <Link className="decoration-border underline underline-offset-4 hover:decoration-current" href="/admin/posts?tab=stuck">
                {o.publisher.stuck} stuck
              </Link>
            </dd>
          </div>
        </dl>
        {!hb && (
          <p className="text-muted-foreground mt-3 text-xs">
            The heartbeat is written on each run from this version on, so it fills in after the next run.
          </p>
        )}
      </Panel>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <Panel title="Results by platform" description="Posts due in the last 7 days." flush>
          <Table className="min-w-[420px]">
            <thead>
              <tr>
                <Th>Platform</Th>
                <Th className="text-right">Published</Th>
                <Th className="text-right">Failed</Th>
                <Th className="text-right">Success rate</Th>
              </tr>
            </thead>
            <tbody>
              {o.platforms.map((p) => (
                <tr key={p.platform}>
                  <Td>
                    <span className="flex items-center gap-2">
                      <PlatformIcon platform={p.platform} className="size-4" />
                      {PLATFORM_LABELS[p.platform]}
                    </span>
                  </Td>
                  <Td className="text-right font-mono tabular-nums">{p.published}</Td>
                  <Td className="text-right font-mono tabular-nums">{p.failed}</Td>
                  <Td className="text-right">
                    {p.total === 0 ? (
                      <span className="text-muted-foreground">No posts</span>
                    ) : (
                      <Pill tone={p.failed / p.total > 0.2 ? "bad" : p.failed ? "warn" : "good"}>
                        {Math.round((p.published / p.total) * 100)}%
                      </Pill>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Panel>

        <Panel title="Newest workspaces" actions={<Link className="text-sm underline-offset-4 hover:underline" href="/admin/workspaces">View all</Link>} flush>
          {o.recentWorkspaces.length === 0 ? (
            <Empty>No workspaces yet.</Empty>
          ) : (
            <ul className="divide-y">
              {o.recentWorkspaces.map((w) => (
                <li key={w.id} className="flex items-center justify-between gap-3 px-4 py-3 sm:px-5">
                  <div className="min-w-0">
                    <Link href={`/admin/workspaces/${w.id}`} className="block truncate text-sm font-medium underline-offset-4 hover:underline">
                      {w.name}
                    </Link>
                    <span className="text-muted-foreground block truncate text-xs">{w.owner ?? "No members"}</span>
                  </div>
                  <span className="text-muted-foreground shrink-0 text-xs">
                    <Ago date={w.createdAt} />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      <Panel title="Recent admin actions" actions={<Link className="text-sm underline-offset-4 hover:underline" href="/admin/audit">Audit log</Link>} flush>
        {o.recentAudit.length === 0 ? (
          <Empty>Nothing yet. Every action taken here is recorded.</Empty>
        ) : (
          <ul className="divide-y">
            {o.recentAudit.map((a) => (
              <AuditLine key={a.id} entry={a} />
            ))}
          </ul>
        )}
      </Panel>
    </>
  );
}

function summaryText(summary: unknown): string {
  const s = (summary ?? {}) as { processed?: number; published?: number; failed?: number; paused?: boolean };
  if (s.paused) return "Skipped (paused)";
  if (!s.processed) return "Nothing was due";
  return `${s.published ?? 0} published, ${s.failed ?? 0} failed`;
}

function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** This week against the week before, in words. */
function trend(now: number, before: number) {
  if (now === before) return "same as the week before";
  const diff = now - before;
  return `${diff > 0 ? "+" : "−"}${Math.abs(diff)} on the week before`;
}
