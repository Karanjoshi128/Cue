import type { CronHeartbeat } from "@prisma/client";
import { featureAvailableAnywhere, type EarlyFeature } from "@/lib/plans";
import { prisma } from "@/lib/prisma";

// The scheduled jobs and whether each one still runs. Two readers: the admin
// System page (admin-health.ts), and the server's watcher, which emails the
// platform admins (api/cron/watch, ops/oracle-vm/cue-watch.mjs).

const MIN = 60_000;
const HOUR = 60 * MIN;

interface CronJob {
  name: string;
  label: string;
  about: string;
  everyMs: number;
  /** Silence this long means it has stopped. Three missed runs, unless the job says otherwise. */
  lateAfterMs?: number;
  /** While this is off everywhere the job has nothing to do, and writes no heartbeat. */
  feature?: EarlyFeature;
}

/**
 * Every scheduled job that writes a CronHeartbeat. The schedules are the
 * systemd timers in ops/oracle-vm (06-cron.sh, 07-backup.sh and 10-watch.sh);
 * keep them in step.
 */
export const CRON_JOBS: CronJob[] = [
  { name: "publish", label: "Publisher", everyMs: 5 * MIN, about: "Publishes posts that are due (POST /api/cron/publish)." },
  { name: "mailer", label: "Mailer", everyMs: 1 * MIN, about: "Sends queued campaign emails (POST /api/cron/mailer)." },
  { name: "automations", label: "Instagram automations", everyMs: 5 * MIN, feature: "ig_automations", about: "Checks comments behind Meta's webhooks (POST /api/cron/automations)." },
  { name: "reply-desk", label: "Reply Desk", everyMs: 5 * MIN, feature: "reply_desk", about: "Reads new comments into the inbox (POST /api/cron/reply-desk)." },
  { name: "media-retention", label: "Video clean-up", everyMs: 60 * MIN, about: "Deletes videos 7 days after they go live (POST /api/cron/media-retention)." },
  { name: "backup", label: "Nightly backup", everyMs: 24 * HOUR, lateAfterMs: 26 * HOUR, about: "Saves the database and the server's settings, encrypted, here and off site (cue-backup)." },
  { name: "watch", label: "Watcher", everyMs: 5 * MIN, about: "Checks the server and emails the platform admins when something stops (cue-watch)." },
];

export type JobState = "running" | "late" | "failed" | "never";

export interface JobStatus extends Omit<CronJob, "everyMs"> {
  /** null: a heartbeat from a job that isn't in the list, so its schedule is unknown. */
  everyMs: number | null;
  heartbeat: CronHeartbeat | null;
  state: JobState;
}

function stateOf(job: Pick<JobStatus, "everyMs" | "lateAfterMs" | "heartbeat">, now: Date): JobState {
  if (!job.heartbeat) return "never";
  if (!job.heartbeat.ok) return "failed";
  const lateAfter = job.lateAfterMs ?? (job.everyMs === null ? Infinity : 3 * job.everyMs);
  return now.getTime() - job.heartbeat.lastRunAt.getTime() > lateAfter ? "late" : "running";
}

/** Every known job, then any other that left a heartbeat. */
export async function readJobs(now = new Date()): Promise<JobStatus[]> {
  const heartbeats = await prisma.cronHeartbeat.findMany({ orderBy: { name: "asc" } });
  const known = new Set(CRON_JOBS.map((j) => j.name));
  return [
    ...CRON_JOBS.map((j) => ({ ...j, heartbeat: heartbeats.find((h) => h.name === j.name) ?? null })),
    ...heartbeats
      .filter((h) => !known.has(h.name))
      .map((h) => ({ name: h.name, label: h.name, everyMs: null, about: "Not in the list of known jobs.", heartbeat: h })),
  ].map((j) => ({ ...j, state: stateOf(j, now) }));
}

/** The watcher itself, and the other jobs that stopped or whose last run failed. */
export async function jobsForWatcher(now = new Date()): Promise<{ watcher: JobStatus; stopped: JobStatus[] }> {
  const jobs = await readJobs(now);
  const stopped = jobs.filter((j) => j.state !== "running" && j.name !== "watch");
  const inUse = await Promise.all(stopped.map((j) => !j.feature || featureAvailableAnywhere(j.feature)));
  return { watcher: jobs.find((j) => j.name === "watch")!, stopped: stopped.filter((_, i) => inUse[i]) };
}
