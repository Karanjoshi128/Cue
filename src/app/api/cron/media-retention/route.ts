import { NextRequest, NextResponse } from "next/server";
import { authorizeCron } from "@/lib/cron-auth";
import { log } from "@/lib/log";
import { runMediaRetention } from "@/lib/media-retention";
import { recordHeartbeat } from "@/lib/platform-settings";
import { pruneResponseTimes } from "@/lib/response-times";
import { purgeDueWorkspaces } from "@/lib/workspace-deletion";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

// Hourly clean-up, called by the VM's cue-cron-media-retention timer:
//   1. deletes videos 7 days after their post went live (src/lib/media-retention.ts);
//   2. deletes workspaces whose 30 days since an admin deleted them are up
//      (src/lib/workspace-deletion.ts);
//   3. deletes response times older than 90 days (src/lib/response-times.ts).
export async function POST(req: NextRequest) {
  if (!authorizeCron(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const result = await runMediaRetention();
    // Its own failure mustn't hide the video clean-up's result, so it reports
    // in the summary instead of failing the run.
    const workspaces = await purgeDueWorkspaces().catch((e: unknown) => {
      log.error("media-retention", "workspace purge failed", { err: e });
      return { workspacesDeleted: 0, workspaceDeleteErrors: 1 };
    });
    await recordHeartbeat("media-retention", true, { ...result, ...workspaces });
    await pruneResponseTimes().catch((err) => log.error("media-retention", "old response times not deleted", { err }));
    return NextResponse.json({ ok: true, ...result, ...workspaces });
  } catch (err) {
    log.error("cron", "job failed", { job: "media-retention", err });
    const message = err instanceof Error ? err.message : String(err);
    await recordHeartbeat("media-retention", false, undefined, message);
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
