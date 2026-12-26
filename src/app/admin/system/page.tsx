import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { getSystemPage } from "@/lib/admin-health";
import type { JobState } from "@/lib/cron-jobs";
import { formatBytes } from "@/lib/plans";
import {
  AdminHeader,
  Ago,
  DiskMeter,
  Empty,
  Mono,
  Panel,
  Pill,
  StatTile,
  summaryWords,
  Table,
  Td,
  Th,
  ToneIcon,
  When,
} from "@/components/admin/admin-ui";

export const metadata = { title: "System" };
// Live numbers on every visit: never cached or prerendered.
export const dynamic = "force-dynamic";

const JOB_PILL: Record<JobState, { tone: "good" | "warn" | "bad" | "idle"; label: string }> = {
  running: { tone: "good", label: "Running" },
  late: { tone: "bad", label: "Late" },
  failed: { tone: "bad", label: "Last run failed" },
  never: { tone: "idle", label: "No runs recorded yet" },
};

/** "Every 5 minutes", "Every minute", "Every hour", "Every day". */
function every(ms: number | null) {
  if (ms === null) return "Unknown schedule";
  const min = Math.round(ms / 60_000);
  if (min === 1) return "Every minute";
  if (min === 60) return "Every hour";
  if (min === 24 * 60) return "Every day";
  return min % 60 === 0 ? `Every ${min / 60} hours` : `Every ${min} minutes`;
}

/** A length of time in its two largest units: "3 d 4 h", "5 h 12 min", "40 s". */
function duration(sec: number) {
  const d = Math.floor(sec / 86_400);
  const h = Math.floor((sec % 86_400) / 3_600);
  const m = Math.floor((sec % 3_600) / 60);
  if (d) return `${d} d ${h} h`;
  if (h) return `${h} h ${m} min`;
  if (m) return `${m} min`;
  return `${Math.floor(sec)} s`;
}

function plural(n: number, word: string) {
  return `${n.toLocaleString("en-IN")} ${word}${n === 1 ? "" : "s"}`;
}

/** The root disk warns under 10% free (at least 2 GB): Postgres and the logs need room to write. */
const rootMinFree = (total: number) => Math.max(2 * 1024 ** 3, total * 0.1);

export default async function AdminSystemPage() {
  const s = await getSystemPage();
  const { server, database: db, failures: f } = s;
  const problems = s.jobs.filter((j) => j.state === "failed" || j.state === "late").length;
  const mem = server.memory;
  const memUsed = mem.totalBytes - mem.freeBytes;

  const lastDay: { n: number; text: string; href: string; detail?: React.ReactNode }[] = [
    { n: f.failedTargets, text: `${plural(f.failedTargets, "post")} failed to publish`, href: "/admin/posts?tab=failed" },
    {
      n: f.failedRuns,
      text: `${plural(f.failedRuns, "Instagram automation run")} failed`,
      // One workspace: straight to it. Several: each is linked below.
      href: f.failedRunsByWorkspace.length === 1 ? `/admin/workspaces/${f.failedRunsByWorkspace[0].id}` : "/admin/platform",
      detail:
        f.failedRunsByWorkspace.length > 1
          ? f.failedRunsByWorkspace.map((w, i) => (
              <span key={w.id}>
                {i > 0 && ", "}
                <Link href={`/admin/workspaces/${w.id}`} className="hover:text-foreground underline-offset-4 hover:underline">
                  {w.name}
                </Link>{" "}
                ({w.count})
              </span>
            ))
          : f.failedRunsByWorkspace[0]
            ? `All in ${f.failedRunsByWorkspace[0].name}`
            : undefined,
    },
    {
      n: f.failedEmails + f.failedCampaigns,
      text:
        f.failedCampaigns > 0
          ? `${plural(f.failedCampaigns, "campaign")} failed, ${plural(f.failedEmails, "email")} not sent`
          : `${plural(f.failedEmails, "email")} not sent`,
      href: "/admin/mailer",
      detail: "Counted in campaigns that were sending in the last 24 hours.",
    },
  ];

  return (
    <>
      <AdminHeader
        eyebrow="Platform"
        title="System"
        description="The scheduled jobs, the server Cue runs on, its disks and database, and what failed in the last day. Read fresh each time this page loads."
        actions={
          <span className="text-muted-foreground text-xs">
            As of <When date={s.now} pattern="d MMM, HH:mm:ss" />
          </span>
        }
      />

      <Panel
        title="Background jobs"
        description="A job is late after three missed runs, the nightly backup after 26 hours. The platform admins get an email when one stops."
        actions={problems ? <Pill tone="bad">{problems} need a look</Pill> : <Pill tone="good">All running</Pill>}
        flush
      >
        <Table className="min-w-[820px]">
          <thead>
            <tr>
              {/* Status second, so it's in view on a phone before the table scrolls. */}
              <Th>Job</Th>
              <Th>Status</Th>
              <Th>Last run</Th>
              <Th>Last result</Th>
              <Th>Schedule</Th>
            </tr>
          </thead>
          <tbody>
            {s.jobs.map((j) => {
              const pill = JOB_PILL[j.state];
              const hb = j.heartbeat;
              return (
                <tr key={j.name}>
                  <Td>
                    <div className="font-medium">{j.label}</div>
                    <div className="text-muted-foreground max-w-sm text-xs">{j.about}</div>
                  </Td>
                  <Td>
                    <Pill tone={pill.tone}>{pill.label}</Pill>
                  </Td>
                  <Td className="text-xs">{hb ? <Ago date={hb.lastRunAt} /> : <span className="text-muted-foreground">Never</span>}</Td>
                  <Td className="max-w-xs text-xs break-words">
                    {!hb ? (
                      <span className="text-muted-foreground">No runs recorded yet</span>
                    ) : hb.ok ? (
                      summaryWords(hb.summary)
                    ) : (
                      <span className="text-destructive">{hb.error ?? "Failed"}</span>
                    )}
                  </Td>
                  <Td className="text-xs whitespace-nowrap">{every(j.everyMs)}</Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      </Panel>

      <Panel title="Last 24 hours" description="Failures across every workspace, each linking to where to look." flush>
        <ul className="divide-y">
          {lastDay.map((row) => (
            <li key={row.href + row.text}>
              <div className="flex items-start gap-3 px-4 py-3 text-sm sm:px-5">
                <ToneIcon tone={row.n ? "bad" : "good"} className="mt-0.5 size-4" />
                <div className="min-w-0 flex-1">
                  <Link href={row.href} className="font-medium underline-offset-4 hover:underline">
                    {row.text}
                  </Link>
                  {row.n > 0 && row.detail && <div className="text-muted-foreground mt-0.5 text-xs">{row.detail}</div>}
                </div>
                <Link href={row.href} aria-hidden tabIndex={-1} className="text-muted-foreground">
                  <ChevronRight className="size-4" />
                </Link>
              </div>
            </li>
          ))}
        </ul>
      </Panel>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatTile
          label="Release"
          value={server.release.commit ?? "local"}
          note={
            server.release.deployedAt ? (
              <>
                Deployed <Ago date={server.release.deployedAt} />
              </>
            ) : (
              "Not a release folder: a dev or manual run"
            )
          }
        />
        <StatTile label="App uptime" value={duration(server.processUptimeSec)} note={`Node ${server.node}`} />
        <StatTile label="Server uptime" value={duration(server.serverUptimeSec)} note={server.platform} />
        <StatTile
          label="Load"
          value={server.load ? server.load[0].toFixed(2) : "-"}
          note={
            server.load
              ? `1, 5, 15 min: ${server.load.map((l) => l.toFixed(2)).join(", ")} · ${plural(server.cpus, "CPU")}`
              : `Not reported on Windows · ${plural(server.cpus, "CPU")}`
          }
          tone={server.load ? (server.load[0] > server.cpus * 1.5 ? "bad" : server.load[0] > server.cpus ? "warn" : "good") : undefined}
        />
      </div>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <Panel title="Memory" description="The whole server, and this app's own share of it.">
          <div className="space-y-3 text-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4">
              <p>
                <span className="font-mono text-2xl font-semibold tracking-tight">{formatBytes(memUsed)}</span>{" "}
                <span className="text-muted-foreground">used of {formatBytes(mem.totalBytes)}</span>
              </p>
              <p className="font-medium">{formatBytes(mem.freeBytes)} free</p>
            </div>
            <div
              role="meter"
              aria-label="Server memory"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round((memUsed / mem.totalBytes) * 100)}
              className="bg-primary/15 h-3 rounded-full"
            >
              <div className="bg-primary h-full rounded-full" style={{ width: `${(memUsed / mem.totalBytes) * 100}%` }} />
            </div>
            <p className="text-muted-foreground text-xs">
              This app (resident memory): {formatBytes(mem.rssBytes)}. &ldquo;Free&rdquo; leaves out the file cache the system
              would hand back, so it reads lower than what&apos;s really available.
            </p>
          </div>
        </Panel>

        <Panel title="Disks">
          <div className="space-y-6">
            {s.rootDisk ? (
              <DiskMeter
                name="System disk"
                place="the OS, the app, Postgres and logs"
                media={false}
                freeBytes={s.rootDisk.freeBytes}
                totalBytes={s.rootDisk.totalBytes}
                minFreeBytes={rootMinFree(s.rootDisk.totalBytes)}
              />
            ) : (
              <p className="text-muted-foreground text-sm">The system disk&apos;s free space couldn&apos;t be read.</p>
            )}
            {s.mediaDisk?.totalBytes != null && s.mediaDisk.freeBytes != null ? (
              <DiskMeter freeBytes={s.mediaDisk.freeBytes} totalBytes={s.mediaDisk.totalBytes} minFreeBytes={s.mediaDisk.minFreeBytes} />
            ) : (
              <p className="text-muted-foreground text-sm">
                {s.mediaDisk
                  ? `Media disk: ${s.mediaDisk.problem ?? "its size isn't readable from this server"}.`
                  : "No media disk is set up on this server; uploads go to R2."}{" "}
                <Link href="/admin/platform" className="text-foreground underline underline-offset-4">
                  Media storage
                </Link>
              </p>
            )}
          </div>
        </Panel>
      </div>

      <Panel
        title="Database"
        description={
          <>
            Postgres {db.version ?? "(version unknown)"}
            {db.sizeBytes !== null && <> · {formatBytes(db.sizeBytes)} in all</>}
            {db.connections && (
              <>
                {" "}
                · {plural(db.connections.total, "connection")} ({db.connections.active} active, {db.connections.idle} idle
                {db.connections.max !== null && <>, limit {db.connections.max}</>})
              </>
            )}
          </>
        }
        flush
      >
        {!db.tables ? (
          <Empty>The table sizes couldn&apos;t be read.</Empty>
        ) : (
          <Table className="min-w-[420px]">
            <thead>
              <tr>
                <Th>Largest tables</Th>
                <Th className="text-right">Rows (estimate)</Th>
                <Th className="text-right">Size with indexes</Th>
              </tr>
            </thead>
            <tbody>
              {db.tables.map((t) => (
                <tr key={t.name}>
                  <Td>
                    <Mono>{t.name}</Mono>
                  </Td>
                  <Td className="text-right font-mono tabular-nums">
                    {t.rows === null ? <span className="text-muted-foreground">-</span> : t.rows.toLocaleString("en-IN")}
                  </Td>
                  <Td className="text-right font-mono tabular-nums">{formatBytes(t.bytes)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>
    </>
  );
}
