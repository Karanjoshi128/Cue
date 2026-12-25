"use client";

import { createContext, useContext, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Check, Copy, Loader2, LogIn, X } from "lucide-react";
import type { AdminResult } from "@/lib/admin-actions";
import {
  addWorkspaceNote,
  adminRetestStorage,
  bulkTargetAction,
  clearAnnouncement,
  deleteWorkspaceNow,
  scheduleWorkspaceDeletion,
  setAnnouncement,
  setPublishingPaused,
  setSiteTheme,
  setUserRole,
  setEarlyFeature,
  setOptInFeature,
  setYoutubeRuleExempt,
  setWorkspaceFeature,
  setWorkspacePlan,
} from "@/lib/admin-actions";
import type { StorageTestResult } from "@/lib/storage-config";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { SITE_THEMES, type SiteThemeKey } from "@/lib/site-themes";
import { ThemeMiniature } from "@/components/theme-miniature";

// Client controls for the admin panel. Each one calls a server action from
// src/lib/admin-actions.ts, shows its message, and refreshes the page.

export function useRun() {
  const router = useRouter();
  const [pending, start] = useTransition();
  function run(fn: () => Promise<AdminResult | undefined>, after?: () => void) {
    start(async () => {
      let res: AdminResult | undefined;
      try {
        res = await fn();
      } catch (e) {
        // A redirect from the action surfaces here as navigation, not an error.
        if (e instanceof Error && e.message.includes("NEXT_REDIRECT")) return;
        toast.error("Couldn't reach Cue. Try again.");
        return;
      }
      if (res && !res.ok) {
        toast.error(res.error);
        return;
      }
      if (res?.message) toast.success(res.message);
      after?.();
      router.refresh();
    });
  }
  return { pending, run };
}

/**
 * A button that runs an admin action, after a confirmation dialog when the
 * action is risky. `reason` decides whether the dialog asks why (it goes in
 * the audit log).
 */
export function ActionButton({
  label,
  action,
  title,
  description,
  reason = "none",
  confirmLabel,
  destructive,
  variant = "outline",
  size = "sm",
  className,
  onDone,
}: {
  label: React.ReactNode;
  action: (reason: string) => Promise<AdminResult>;
  /** Present = confirm in a dialog first. */
  title?: string;
  description?: React.ReactNode;
  reason?: "required" | "optional" | "none";
  confirmLabel?: string;
  destructive?: boolean;
  variant?: "outline" | "default" | "ghost" | "destructive" | "ink";
  size?: "sm" | "default" | "xs";
  className?: string;
  /** Runs after the action succeeds (e.g. to clear a selection). */
  onDone?: () => void;
}) {
  const { pending, run } = useRun();
  const [open, setOpen] = useState(false);
  const [why, setWhy] = useState("");
  const needsDialog = !!title || reason !== "none";
  const reasonMissing = reason === "required" && why.trim().length < 3;

  function go() {
    run(() => action(why), () => {
      setOpen(false);
      setWhy("");
      onDone?.();
    });
  }

  return (
    <>
      <Button
        variant={variant}
        size={size}
        className={className}
        disabled={pending}
        onClick={() => (needsDialog ? setOpen(true) : go())}
      >
        {pending && !needsDialog && <Loader2 className="animate-spin" />}
        {label}
      </Button>
      {needsDialog && (
        <Dialog open={open} onOpenChange={(o) => !pending && setOpen(o)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{title ?? (typeof label === "string" ? label : "Are you sure?")}</DialogTitle>
              {description && <DialogDescription>{description}</DialogDescription>}
            </DialogHeader>
            {reason !== "none" && (
              <div className="space-y-1.5">
                <Label htmlFor="admin-reason">
                  Reason {reason === "optional" && <span className="text-muted-foreground font-normal">(optional)</span>}
                </Label>
                <Textarea
                  id="admin-reason"
                  value={why}
                  onChange={(e) => setWhy(e.target.value)}
                  placeholder="Recorded in the audit log"
                  maxLength={500}
                  rows={3}
                />
              </div>
            )}
            <DialogFooter>
              <Button variant="outline" onClick={() => setOpen(false)} disabled={pending}>
                Cancel
              </Button>
              <Button
                variant={destructive ? "destructive" : "default"}
                onClick={go}
                disabled={pending || reasonMissing}
              >
                {pending && <Loader2 className="animate-spin" />}
                {confirmLabel ?? (typeof label === "string" ? label : "Confirm")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

// Mirrors PLANS in src/lib/plans.ts, which this client file can't import (it
// pulls in Prisma). Unlimited is internal: for Cue's own or comped workspaces.
const PLAN_LABELS = { FREE: "Free", PRO: "Pro", AGENCY: "Agency", UNLIMITED: "Unlimited (internal)" };

/**
 * The workspace's tier. Changing it applies to everyone in the workspace and
 * changes what they can do, so it asks first (with an optional reason).
 */
export function PlanSelect({
  workspaceId,
  plan,
  size = "default",
  workspaceName,
}: {
  workspaceId: string;
  plan: keyof typeof PLAN_LABELS;
  size?: "sm" | "default";
  workspaceName?: string;
}) {
  const { pending, run } = useRun();
  const [next, setNext] = useState<keyof typeof PLAN_LABELS | null>(null);
  const [why, setWhy] = useState("");
  const name = workspaceName ?? "this workspace";
  const close = () => {
    setNext(null);
    setWhy("");
  };
  return (
    <>
      <Select
        value={plan}
        items={PLAN_LABELS}
        onValueChange={(v) => v !== plan && setNext(v as keyof typeof PLAN_LABELS)}
      >
        <SelectTrigger
          size={size}
          className={size === "sm" ? "w-40" : "w-48"}
          disabled={pending}
          aria-label={workspaceName ? `Plan for ${workspaceName}` : "Plan"}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {(Object.keys(PLAN_LABELS) as (keyof typeof PLAN_LABELS)[]).map((p) => (
            <SelectItem key={p} value={p}>
              {PLAN_LABELS[p]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Dialog open={!!next} onOpenChange={(o) => !pending && !o && close()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Move {name} from {PLAN_LABELS[plan]} to {next ? PLAN_LABELS[next] : ""}?
            </DialogTitle>
            <DialogDescription>
              The new limits apply to everyone in the workspace straight away. Nothing is deleted: if they&apos;re
              already over a lower plan&apos;s limits, adding more is refused until usage comes down.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={`plan-reason-${workspaceId}`}>
              Reason <span className="text-muted-foreground font-normal">(optional)</span>
            </Label>
            <Textarea
              id={`plan-reason-${workspaceId}`}
              value={why}
              onChange={(e) => setWhy(e.target.value)}
              placeholder="e.g. Paid by bank transfer, invoice 1042"
              maxLength={500}
              rows={2}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={close} disabled={pending}>
              Keep {PLAN_LABELS[plan]}
            </Button>
            <Button
              disabled={pending || !next}
              onClick={() => next && run(() => setWorkspacePlan(workspaceId, next, why), close)}
            >
              {pending && <Loader2 className="animate-spin" />}
              Move to {next ? PLAN_LABELS[next] : ""}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

const ROLE_LABELS = { ADMIN: "Admin", MANAGER: "Manager" };

/**
 * Someone's role. With `workspaceId`, their role in that workspace (the
 * workspace page); without, in their active workspace (the Users page).
 */
export function RoleSelect({
  userId,
  role,
  workspaceId,
}: {
  userId: string;
  role: "ADMIN" | "MANAGER";
  workspaceId?: string;
}) {
  const { pending, run } = useRun();
  return (
    <Select
      value={role}
      items={ROLE_LABELS}
      onValueChange={(v) => v !== role && run(() => setUserRole(userId, String(v), workspaceId))}
    >
      <SelectTrigger size="sm" className="w-28" disabled={pending} aria-label="Role">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="ADMIN">Admin</SelectItem>
        <SelectItem value="MANAGER">Manager</SelectItem>
      </SelectContent>
    </Select>
  );
}

export function FeatureSwitch({
  workspaceId,
  feature,
  optIn = false,
  enabled,
  label,
  description,
}: {
  workspaceId: string;
  feature: string;
  optIn?: boolean;
  enabled: boolean;
  label: string;
  description: string;
}) {
  const { pending, run } = useRun();
  const fieldId = `feature-${feature}`;
  return (
    <div className="flex items-start justify-between gap-4 py-3">
      <label htmlFor={fieldId} className="min-w-0 cursor-pointer">
        <span className="block text-sm font-medium">{label}</span>
        <span className="text-muted-foreground block text-xs">{description}</span>
      </label>
      <Switch
        id={fieldId}
        checked={enabled}
        disabled={pending}
        onCheckedChange={(on) => run(() => (optIn ? setOptInFeature : setWorkspaceFeature)(workspaceId, feature, on))}
        aria-label={label}
      />
    </div>
  );
}

/**
 * Unlocks a feature still waiting on Meta or Google for one workspace, ahead
 * of launch (Admin → Users). It applies to everyone in that workspace.
 */
export function EarlySwitch({
  workspaceId,
  workspaceName,
  feature,
  label,
  unlocked,
}: {
  workspaceId: string;
  workspaceName: string;
  feature: string;
  label: string;
  unlocked: boolean;
}) {
  const { pending, run } = useRun();
  return (
    <label className="flex cursor-pointer items-center gap-2 text-xs whitespace-nowrap">
      <Switch
        size="sm"
        checked={unlocked}
        disabled={pending}
        onCheckedChange={(on) => run(() => setEarlyFeature(workspaceId, feature, on))}
        aria-label={`${label} for ${workspaceName}`}
      />
      <span className={unlocked ? "text-foreground" : "text-muted-foreground"}>{label}</span>
    </label>
  );
}

/** Per person: their API key and AI connector skip the YouTube approval rule. */
export function YoutubeRuleSwitch({ userId, email, exempt }: { userId: string; email: string; exempt: boolean }) {
  const { pending, run } = useRun();
  return (
    <label
      className="flex cursor-pointer items-center gap-2 text-xs whitespace-nowrap"
      title="On: this person's API key and AI connector can schedule YouTube posts without approval, and see YouTube channel names and links. Turning it off sends the ones still waiting for approval."
    >
      <Switch
        size="sm"
        checked={exempt}
        disabled={pending}
        onCheckedChange={(on) => run(() => setYoutubeRuleExempt(userId, on))}
        aria-label={`Skip the YouTube rule for ${email}`}
      />
      <span className={exempt ? "text-foreground" : "text-muted-foreground"}>Skip YouTube rule</span>
    </label>
  );
}

const CHECK_TITLES = {
  write: "Write a test file",
  public: "Read it from the public URL",
  cleanup: "Remove the test file",
} as const;

export function RetestStorageButton({ workspaceId }: { workspaceId: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [result, setResult] = useState<StorageTestResult | { ok: false; checks: []; error: string } | null>(null);
  return (
    <div className="space-y-2">
      <Button
        variant="outline"
        size="sm"
        disabled={pending}
        onClick={() =>
          start(async () => {
            const res = await adminRetestStorage(workspaceId).catch(() => ({
              ok: false as const,
              checks: [] as [],
              error: "Couldn't reach Cue. Try again.",
            }));
            setResult(res);
            if (res.ok) toast.success("The bucket checks out");
            router.refresh();
          })
        }
      >
        {pending && <Loader2 className="animate-spin" />}
        Re-test
      </Button>
      {result && (
        <ul className="space-y-1 text-xs" aria-live="polite">
          {"error" in result && result.error && <li className="text-destructive">{result.error}</li>}
          {result.checks.map((c) => (
            <li key={c.id} className={cn(c.status === "fail" ? "text-destructive" : c.status === "warn" ? "text-standby-ink" : "text-muted-foreground")}>
              {c.status === "ok" ? "Passed" : c.status === "fail" ? "Failed" : c.status === "warn" ? "Warning" : "Skipped"}: {CHECK_TITLES[c.id]}
              {c.detail ? `. ${c.detail}` : ""}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The typed-name + reason form shared by both delete dialogs. */
function useDeleteForm(name: string) {
  const [typed, setTyped] = useState("");
  const [why, setWhy] = useState("");
  const ready = typed.trim() === name && why.trim().length >= 3;
  const fields = (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <Label htmlFor="confirm-name">Type the workspace name to confirm</Label>
        <Input id="confirm-name" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={name} autoComplete="off" />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="delete-reason">Reason</Label>
        <Textarea id="delete-reason" value={why} onChange={(e) => setWhy(e.target.value)} placeholder="Recorded in the audit log" rows={2} maxLength={500} />
      </div>
    </div>
  );
  return { typed, why, ready, fields };
}

/**
 * "Delete workspace": schedules the deletion. The workspace is suspended at
 * once and deleted for good after `days` days, unless an admin restores it.
 */
export function ScheduleDeleteButton({ workspaceId, name, days }: { workspaceId: string; name: string; days: number }) {
  const { pending, run } = useRun();
  const [open, setOpen] = useState(false);
  const form = useDeleteForm(name);
  return (
    <>
      <Button variant="destructive" size="sm" onClick={() => setOpen(true)}>
        Delete workspace
      </Button>
      <Dialog open={open} onOpenChange={(o) => !pending && setOpen(o)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete {name}?</DialogTitle>
            <DialogDescription>
              Its members are locked out now, its API keys stop working and nothing publishes. In {days} days the
              workspace, its members, clients, connected accounts, posts, API keys and the media it stored on Cue are
              deleted for good. Until then you can restore it from this page.
            </DialogDescription>
          </DialogHeader>
          {form.fields}
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={pending}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={pending || !form.ready}
              onClick={() => run(() => scheduleWorkspaceDeletion(workspaceId, form.typed, form.why), () => setOpen(false))}
            >
              {pending && <Loader2 className="animate-spin" />}
              Delete in {days} days
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * Deletes a workspace that's already waiting to be deleted, right away. Like
 * GitHub's sudo mode, it needs a recent sign-in: without one, the dialog
 * offers to sign in again and come back here.
 */
export function DeleteNowButton({
  workspaceId,
  name,
  fresh,
  freshMinutes,
  returnTo,
}: {
  workspaceId: string;
  name: string;
  /** Signed in within the last `freshMinutes`. */
  fresh: boolean;
  freshMinutes: number;
  /** Where to come back to after signing in again. */
  returnTo: string;
}) {
  const { pending, run } = useRun();
  const [open, setOpen] = useState(false);
  const form = useDeleteForm(name);
  // Sign out, then sign in, then back here. A plain link (not <Link>), so it
  // is never prefetched: prefetching /logout would sign the admin out.
  const signInAgain = `/logout?next=${encodeURIComponent(`/login?next=${encodeURIComponent(returnTo)}`)}`;
  return (
    <>
      <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={() => setOpen(true)}>
        Delete now
      </Button>
      <Dialog open={open} onOpenChange={(o) => !pending && setOpen(o)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete {name} now?</DialogTitle>
            <DialogDescription>
              {fresh
                ? "Deletes it for good straight away instead of waiting: everything in it, and the media it stored on Cue. It can't be restored afterwards."
                : `Deleting for good straight away needs a sign-in in the last ${freshMinutes} minutes, so an unattended session can't do it. Sign in again, then come back to this page.`}
            </DialogDescription>
          </DialogHeader>
          {fresh && form.fields}
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={pending}>
              Cancel
            </Button>
            {fresh ? (
              <Button
                variant="destructive"
                disabled={pending || !form.ready}
                onClick={() => run(() => deleteWorkspaceNow(workspaceId, form.typed, form.why))}
              >
                {pending && <Loader2 className="animate-spin" />}
                Delete permanently
              </Button>
            ) : (
              // A real link (it navigates), styled as the dialog's main button.
              <a href={signInAgain} className={buttonVariants()}>
                <LogIn /> Sign in again
              </a>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

// ---------------------------------------------------------------------------
// Bulk selection (the Posts tables)
// ---------------------------------------------------------------------------

type BulkKind = "retry" | "cancel" | "release";

const BulkContext = createContext<{
  ids: string[];
  selected: Set<string>;
  toggle: (id: string) => void;
  setAll: (on: boolean) => void;
  clear: () => void;
} | null>(null);

function useBulk() {
  const ctx = useContext(BulkContext);
  if (!ctx) throw new Error("Bulk controls must sit inside <BulkSelection>.");
  return ctx;
}

/**
 * Holds which rows of a table are ticked. `ids` are the rows on screen:
 * a row that leaves the page (retried, say) drops out of the selection.
 * Give it a `key` per tab and page, so moving on starts fresh.
 */
export function BulkSelection({ ids, children }: { ids: string[]; children: React.ReactNode }) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const value = useMemo(() => {
    const selected = new Set(ids.filter((id) => picked.has(id)));
    return {
      ids,
      selected,
      toggle: (id: string) =>
        setPicked((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        }),
      setAll: (on: boolean) => setPicked(on ? new Set(ids) : new Set()),
      clear: () => setPicked(new Set()),
    };
  }, [ids, picked]);
  return <BulkContext.Provider value={value}>{children}</BulkContext.Provider>;
}

const checkboxClass = "accent-foreground size-4 cursor-pointer align-middle";

export function BulkCheckbox({ id, label }: { id: string; label: string }) {
  const { selected, toggle } = useBulk();
  return <input type="checkbox" className={checkboxClass} checked={selected.has(id)} onChange={() => toggle(id)} aria-label={label} />;
}

export function BulkAllCheckbox() {
  const { ids, selected, setAll } = useBulk();
  const all = ids.length > 0 && selected.size === ids.length;
  return (
    <input
      type="checkbox"
      className={checkboxClass}
      checked={all}
      ref={(el) => {
        if (el) el.indeterminate = selected.size > 0 && !all;
      }}
      onChange={() => setAll(!all)}
      aria-label={all ? "Clear the selection" : "Select every post on this page"}
    />
  );
}

const BULK_COPY: Record<BulkKind, {
  label: string;
  title: (n: number) => string;
  description: string;
  reason: "required" | "optional";
  confirm: (n: number) => string;
  destructive?: boolean;
}> = {
  retry: {
    label: "Retry",
    title: (n) => `Retry ${n} failed post${n === 1 ? "" : "s"}?`,
    description: "Each goes back to the queue for the next publisher run. Ones that can't be retried yet (awaiting approval, or their video was removed) are skipped.",
    reason: "optional",
    confirm: (n) => `Retry ${n}`,
  },
  release: {
    label: "Release",
    title: (n) => `Release ${n} stuck post${n === 1 ? "" : "s"}?`,
    description: "Puts them back in the queue. Any a publisher run took in the last 10 minutes are skipped, so nothing goes out twice.",
    reason: "optional",
    confirm: (n) => `Release ${n}`,
  },
  cancel: {
    label: "Cancel",
    title: (n) => `Cancel ${n} post${n === 1 ? "" : "s"}?`,
    description: "They won't go out to these accounts. Each workspace sees them as failed, with your reason.",
    reason: "required",
    confirm: (n) => `Cancel ${n}`,
    destructive: true,
  },
};

/** The bar that appears at the bottom of the screen once rows are ticked. */
export function BulkBar({ kind }: { kind: BulkKind }) {
  const { selected, clear } = useBulk();
  const n = selected.size;
  if (n === 0) return null;
  const copy = BULK_COPY[kind];
  const ids = [...selected];
  return (
    <>
      {/* Room at the end of the page, so the bar never covers the last row or the pager. */}
      <div className="h-14" aria-hidden />
      <div
        role="region"
        aria-label="Selected posts"
        className="bg-card fixed inset-x-0 bottom-4 z-40 mx-auto flex w-fit max-w-[calc(100%-2rem)] items-center gap-3 rounded-xl border py-2 pr-2 pl-4 text-sm shadow-lg"
      >
        <span className="font-medium tabular-nums">{n} selected</span>
        <ActionButton
          label={`${copy.label} ${n}`}
          variant={copy.destructive ? "destructive" : "default"}
          action={(why) => bulkTargetAction(kind, ids, why)}
          title={copy.title(n)}
          description={copy.description}
          reason={copy.reason}
          confirmLabel={copy.confirm(n)}
          destructive={copy.destructive}
          onDone={clear}
        />
        <Button variant="ghost" size="sm" onClick={clear} aria-label="Clear the selection">
          <X />
        </Button>
      </div>
    </>
  );
}

export function PauseControl({ paused, reason }: { paused: boolean; reason: string | null }) {
  const { pending, run } = useRun();
  const [open, setOpen] = useState(false);
  const [why, setWhy] = useState("");
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-medium">{paused ? "Publishing is paused" : "Publishing is running"}</div>
          <p className="text-muted-foreground text-xs">
            {paused
              ? `Nothing goes out until you resume.${reason ? ` Reason: ${reason}` : ""}`
              : "Scheduled posts go out every 5 minutes. Pausing holds every workspace's posts, including Post now."}
          </p>
        </div>
        {paused ? (
          <Button size="sm" disabled={pending} onClick={() => run(() => setPublishingPaused(false))}>
            {pending && <Loader2 className="animate-spin" />}
            Resume publishing
          </Button>
        ) : (
          <Button size="sm" variant="destructive" onClick={() => setOpen(true)}>
            Pause publishing
          </Button>
        )}
      </div>
      <Dialog open={open} onOpenChange={(o) => !pending && setOpen(o)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Pause publishing everywhere?</DialogTitle>
            <DialogDescription>
              No workspace&apos;s posts go out while paused, and Post now is refused. Everyone sees a notice.
              When you resume, overdue posts go out on the next run.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="pause-reason">Reason</Label>
            <Textarea id="pause-reason" value={why} onChange={(e) => setWhy(e.target.value)} rows={2} maxLength={500} placeholder="Shown in the audit log" />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={pending}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={pending || why.trim().length < 3}
              onClick={() => run(() => setPublishingPaused(true, why), () => setOpen(false))}
            >
              {pending && <Loader2 className="animate-spin" />}
              Pause
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function AnnouncementControl({
  current,
  tone,
}: {
  current: string | null;
  tone: "info" | "warning";
}) {
  const { pending, run } = useRun();
  const [text, setText] = useState(current ?? "");
  const [t, setT] = useState<"info" | "warning">(tone);
  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <Label htmlFor="announcement">Message</Label>
        <Textarea
          id="announcement"
          value={text}
          onChange={(e) => setText(e.target.value)}
          maxLength={280}
          rows={3}
          placeholder="e.g. Instagram is having an outage; posts may go out late."
        />
        <p className="text-muted-foreground text-xs">{text.length}/280 · Shown at the top of the app for every signed-in user until you remove it.</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Select value={t} items={{ info: "Info", warning: "Warning" }} onValueChange={(v) => setT(v as "info" | "warning")}>
          <SelectTrigger size="sm" className="w-32" aria-label="Tone">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="info">Info</SelectItem>
            <SelectItem value="warning">Warning</SelectItem>
          </SelectContent>
        </Select>
        <Button size="sm" disabled={pending || text.trim().length < 3} onClick={() => run(() => setAnnouncement(text, t))}>
          {pending && <Loader2 className="animate-spin" />}
          {current ? "Update banner" : "Publish banner"}
        </Button>
        {current && (
          <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => clearAnnouncement(), () => setText(""))}>
            Remove banner
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * The site theme selector: one card per theme, previewed in both modes.
 * Picking one asks first, because it changes every page for everyone.
 */
export function SiteThemeSelector({ current }: { current: SiteThemeKey }) {
  const { pending, run } = useRun();
  const [chosen, setChosen] = useState<SiteThemeKey | null>(null);
  const target = SITE_THEMES.find((t) => t.key === chosen);
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2" role="radiogroup" aria-label="Site theme">
        {SITE_THEMES.map((t) => {
          const live = t.key === current;
          return (
            <button
              key={t.key}
              type="button"
              role="radio"
              aria-checked={live}
              disabled={pending}
              onClick={() => !live && setChosen(t.key)}
              className={cn(
                "group overflow-hidden rounded-xl border text-left transition-all outline-none focus-visible:ring-3 focus-visible:ring-ring/30 disabled:opacity-60",
                live
                  ? "border-primary/60 shadow-[0_0_0_3px_color-mix(in_oklch,var(--primary)_14%,transparent)]"
                  : "hover:border-[color-mix(in_oklch,var(--border),var(--foreground)_18%)]",
              )}
            >
              <div className="grid h-24 grid-cols-2 overflow-hidden border-b">
                <ThemeMiniature colors={t.light} />
                <ThemeMiniature colors={t.dark} />
              </div>
              <div className="flex items-start gap-3 px-3.5 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-sm font-medium">
                    {t.name}
                    {live && <span className="label-caps text-live-ink">Live</span>}
                  </div>
                  <p className="text-muted-foreground mt-0.5 text-xs">{t.description}</p>
                </div>
                <span
                  className={cn(
                    "mt-0.5 grid size-5 shrink-0 place-items-center rounded-full transition-all",
                    live ? "bg-primary text-primary-foreground" : "shadow-[inset_0_0_0_1.5px_var(--border)]",
                  )}
                >
                  {live && <Check className="size-3" strokeWidth={3} />}
                </span>
              </div>
            </button>
          );
        })}
      </div>
      <Dialog open={!!target} onOpenChange={(o) => !pending && !o && setChosen(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Switch the site to {target?.name}?</DialogTitle>
            <DialogDescription>
              Every page changes at once for everyone: the public site, sign-in and the app. Each person keeps
              their own light or dark setting. You can switch back here any time.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setChosen(null)} disabled={pending}>
              Cancel
            </Button>
            <Button
              disabled={pending || !target}
              onClick={() => target && run(() => setSiteTheme(target.key), () => setChosen(null))}
            >
              {pending && <Loader2 className="animate-spin" />}
              Make it live
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Copies a value (an ID, an email) and says so. */
export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        } catch {
          toast.error("Couldn't copy. Select it and copy instead.");
        }
      }}
      aria-label={`${label}: ${value}`}
      title={copied ? "Copied" : label}
      className="text-muted-foreground hover:text-foreground hover:bg-accent inline-grid size-6 shrink-0 place-items-center rounded-md align-middle transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/30"
    >
      {copied ? <Check className="text-live size-3.5" /> : <Copy className="size-3.5" />}
    </button>
  );
}

/** Adds an internal note to a workspace. Only platform admins ever see notes. */
export function NoteForm({ workspaceId }: { workspaceId: string }) {
  const { pending, run } = useRun();
  const [text, setText] = useState("");
  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        run(() => addWorkspaceNote(workspaceId, text), () => setText(""));
      }}
    >
      <Label htmlFor="workspace-note" className="sr-only">
        New note
      </Label>
      <Textarea
        id="workspace-note"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit();
        }}
        placeholder="e.g. Trial extended to 20 Dec on WhatsApp. Only Cue admins see notes."
        maxLength={2000}
        rows={2}
      />
      <div className="flex items-center justify-between gap-3">
        <span className="text-muted-foreground text-xs">Notes can&apos;t be edited or deleted. Ctrl+Enter adds it.</span>
        <Button type="submit" size="sm" disabled={pending || text.trim().length < 2}>
          {pending && <Loader2 className="animate-spin" />}
          Add note
        </Button>
      </div>
    </form>
  );
}
