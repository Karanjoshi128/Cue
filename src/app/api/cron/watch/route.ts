import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authorizeCron } from "@/lib/cron-auth";
import { jobsForWatcher } from "@/lib/cron-jobs";
import { recordHeartbeat } from "@/lib/platform-settings";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

// For the server's own watcher (ops/oracle-vm/cue-watch.mjs), which emails the
// platform admins when something stops.

// Which scheduled jobs have stopped. `ok` and `state` are about the watcher
// itself, for the check from outside (.github/workflows/watch.yml): does it
// still run, and can it send email? Changes nothing.
export async function GET(req: NextRequest) {
  if (!authorizeCron(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  }
  const { watcher, stopped } = await jobsForWatcher();
  const jobs = stopped.map(({ name, label, state, everyMs, heartbeat }) => ({
    name,
    label,
    state,
    everyMs,
    lastRunAt: heartbeat?.lastRunAt ?? null,
    error: heartbeat?.error ?? null,
  }));
  return NextResponse.json({ ok: watcher.state === "running", state: watcher.state, jobs }, { headers: NO_STORE });
}

const reportSchema = z.object({
  /** How many things are wrong on the server right now. */
  problems: z.number().int().min(0),
  /** Why this check's email couldn't be sent, if it couldn't. */
  undelivered: z.string().nullable(),
});

// The watcher is done with a check.
export async function POST(req: NextRequest) {
  if (!authorizeCron(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const report = reportSchema.safeParse(await req.json().catch(() => null));
  if (!report.success) return NextResponse.json({ error: "Send { problems, undelivered }." }, { status: 400 });
  const { problems, undelivered } = report.data;
  await recordHeartbeat("watch", undelivered === null, { problems }, undelivered === null ? undefined : `An alert couldn't be emailed: ${undelivered}`);
  return NextResponse.json({ ok: true });
}
