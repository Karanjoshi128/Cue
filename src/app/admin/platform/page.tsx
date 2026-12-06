import { getPlatformPage } from "@/lib/admin-data";
import { AnnouncementControl, PauseControl } from "@/components/admin/admin-controls";
import { AdminHeader, Ago, DiskMeter, Mono, Panel, R2Meter, summaryWords, ToneIcon } from "@/components/admin/admin-ui";
import { featureAvailableAnywhere, formatBytes } from "@/lib/plans";

export const metadata = { title: "Platform" };

const files = (n: number) => `${n.toLocaleString("en-IN")} file${n === 1 ? "" : "s"}`;

export default async function AdminPlatformPage() {
  const [
    { settings, heartbeat, automationsHeartbeat, retentionHeartbeat, retentionFailing, mediaStorage, admins },
    automations,
  ] = await Promise.all([
    getPlatformPage(),
    featureAvailableAnywhere("ig_automations"),
  ]);
  return (
    <>
      <AdminHeader
        eyebrow="Controls"
        title="Platform"
        description="Switches that affect every workspace at once."
      />
      <Panel title="Publishing" description="The emergency brake, for an outage or a platform misbehaving.">
        <PauseControl paused={settings.publishingPaused} reason={settings.pausedReason} />
      </Panel>
      <Panel title="Announcement banner" description="A message at the top of the app for every signed-in user.">
        <AnnouncementControl current={settings.announcement} tone={settings.announcementTone} />
      </Panel>
      <Panel title="Publisher heartbeat" description="A timer on Cue's server calls the publisher every 5 minutes (POST /api/cron/publish).">
        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
          <dt className="text-muted-foreground">Last run</dt>
          <dd>{heartbeat ? <Ago date={heartbeat.lastRunAt} /> : "None recorded yet"}</dd>
          <dt className="text-muted-foreground">Result</dt>
          <dd>{heartbeat ? (heartbeat.ok ? "OK" : <span className="text-destructive">{heartbeat.error}</span>) : "-"}</dd>
          <dt className="text-muted-foreground">Details</dt>
          <dd className="min-w-0 break-words">{summaryWords(heartbeat?.summary)}</dd>
        </dl>
      </Panel>
      {automations && (
        <Panel title="Instagram automations heartbeat" description="The comment check every 5 minutes, behind Meta's webhooks (POST /api/cron/automations).">
          <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
            <dt className="text-muted-foreground">Last run</dt>
            <dd>{automationsHeartbeat ? <Ago date={automationsHeartbeat.lastRunAt} /> : "None recorded yet"}</dd>
            <dt className="text-muted-foreground">Result</dt>
            <dd>{automationsHeartbeat ? (automationsHeartbeat.ok ? "OK" : <span className="text-destructive">{automationsHeartbeat.error}</span>) : "-"}</dd>
            <dt className="text-muted-foreground">Details</dt>
            <dd className="min-w-0 break-words">{summaryWords(automationsHeartbeat?.summary)}</dd>
          </dl>
        </Panel>
      )}
      <Panel
        title="Media storage"
        description="New uploads go to the disk on Cue's server (files.trycue.space). R2 takes them while the disk isn't responding or is nearly full. The disk is checked every 30 seconds, R2 every 10 minutes."
      >
        <div className="mb-5 space-y-6 empty:hidden">
          {/* Only when the disk is on this server, so its size can be read. */}
          {mediaStorage.disk?.totalBytes != null && mediaStorage.disk.freeBytes != null && (
            <DiskMeter
              freeBytes={mediaStorage.disk.freeBytes}
              totalBytes={mediaStorage.disk.totalBytes}
              minFreeBytes={mediaStorage.disk.minFreeBytes}
            />
          )}
          {mediaStorage.r2?.ok && (
            <R2Meter
              bucket={mediaStorage.r2.bucket}
              bytes={mediaStorage.r2.bytes}
              files={mediaStorage.r2.files}
              freeTierBytes={mediaStorage.r2.freeTierBytes}
            />
          )}
          {mediaStorage.r2 && !mediaStorage.r2.ok && (
            <p className="text-muted-foreground flex items-center gap-1.5 text-sm">
              <ToneIcon tone="idle" />
              Couldn&apos;t measure R2 just now. Trying again in a minute.
            </p>
          )}
        </div>
        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
          <dt className="text-muted-foreground">New uploads go to</dt>
          <dd>
            {mediaStorage.disk?.ok ? (
              "Server disk"
            ) : (
              <span className="text-destructive">
                R2 ({mediaStorage.disk ? mediaStorage.disk.problem : "the server disk isn't set up on this server"})
              </span>
            )}
          </dd>
          <dt className="text-muted-foreground">Used by posts</dt>
          <dd>
            Server disk: {files(mediaStorage.onDisk.files)}, {formatBytes(mediaStorage.onDisk.bytes)}. R2:{" "}
            {files(mediaStorage.onR2.files)}, {formatBytes(mediaStorage.onR2.bytes)}.
          </dd>
        </dl>
      </Panel>
      <Panel
        title="Video clean-up"
        description="Hourly: deletes each video from storage 7 days after its post went live (POST /api/cron/media-retention)."
      >
        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
          <dt className="text-muted-foreground">Last run</dt>
          <dd>{retentionHeartbeat ? <Ago date={retentionHeartbeat.lastRunAt} /> : "None recorded yet"}</dd>
          <dt className="text-muted-foreground">Result</dt>
          <dd>{retentionHeartbeat ? (retentionHeartbeat.ok ? "OK" : <span className="text-destructive">{retentionHeartbeat.error}</span>) : "-"}</dd>
          <dt className="text-muted-foreground">Details</dt>
          <dd className="min-w-0 break-words">{summaryWords(retentionHeartbeat?.summary)}</dd>
          <dt className="text-muted-foreground">Couldn&apos;t delete</dt>
          <dd>
            {retentionFailing === 0
              ? "None"
              : `${retentionFailing} file${retentionFailing === 1 ? "" : "s"}, retried daily (usually a workspace bucket that was disconnected or whose keys changed)`}
          </dd>
        </dl>
      </Panel>
      <Panel title="Platform admins" description="Set with the PLATFORM_ADMIN_EMAILS environment variable (comma-separated). Without it, the default below applies.">
        <ul className="space-y-1 text-sm">
          {admins.map((a) => (
            <li key={a}><Mono>{a}</Mono></li>
          ))}
        </ul>
        {settings.updatedBy && (
          <p className="text-muted-foreground mt-3 text-xs">
            Settings last changed by {settings.updatedBy} <Ago date={settings.updatedAt} />.
          </p>
        )}
      </Panel>
    </>
  );
}
