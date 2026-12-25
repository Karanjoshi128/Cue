"use client";

import { useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import Link from "next/link";
import { format } from "date-fns";
import { BarChart3, FileText, Link2, Loader2, MessageSquare, type LucideIcon } from "lucide-react";
import { toast } from "sonner";
import { approveWaiting } from "@/lib/actions";
import type { waitingForApproval } from "@/lib/approvals";
import { zoned } from "@/lib/timezone";
import { PlatformIcon, PLATFORM_META } from "@/components/post-bits";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

export type WaitingList = Awaited<ReturnType<typeof waitingForApproval>>;
type WaitingPost = WaitingList["items"][number];

const POLL_RUNS: Record<string, string> = {
  ONE_DAY: "1 day",
  THREE_DAYS: "3 days",
  SEVEN_DAYS: "1 week",
  FOURTEEN_DAYS: "2 weeks",
};

function postCount(n: number) {
  return `${n} post${n === 1 ? "" : "s"}`;
}

function Preview({ media }: { media: WaitingPost["preview"] }) {
  const style = "bg-muted size-14 shrink-0 rounded-lg border object-cover sm:size-20";
  if (media?.type === "IMAGE") {
    // eslint-disable-next-line @next/next/no-img-element
    return <img className={style} src={media.url} alt="" loading="lazy" />;
  }
  if (media?.type === "VIDEO") {
    // Safari on iPhone paints no frame until it is told where to start.
    return <video className={style} src={`${media.url}#t=0.1`} muted playsInline preload="metadata" aria-hidden />;
  }
  return (
    <div className={`${style} text-muted-foreground grid place-items-center`}>
      <FileText className="size-5" aria-hidden />
    </div>
  );
}

function Caption({ body }: { body: string }) {
  const [expanded, setExpanded] = useState(false);
  const text = useRef<HTMLParagraphElement>(null);
  const [clipped, setClipped] = useState(false);

  useEffect(() => {
    const caption = text.current;
    if (!caption || expanded) return;
    const observer = new ResizeObserver(() => setClipped(caption.scrollHeight > caption.clientHeight));
    observer.observe(caption);
    return () => observer.disconnect();
  }, [expanded]);

  return (
    <div>
      <p ref={text} className={expanded ? "whitespace-pre-wrap" : "line-clamp-2 whitespace-pre-wrap"}>{body}</p>
      <button
        hidden={!expanded && !clipped}
        type="button"
        className="text-primary text-xs font-semibold hover:underline"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? "Show less" : "Show all"}
      </button>
    </div>
  );
}

/** Something besides the caption that goes out with the post. */
function Extra({ icon: Icon, label, children }: { icon: LucideIcon; label: string; children: ReactNode }) {
  return (
    <div className="bg-muted/50 flex items-start gap-2 rounded-lg px-2.5 py-1.5 text-xs">
      <Icon className="text-muted-foreground mt-0.5 size-3.5 shrink-0" aria-hidden />
      <div className="min-w-0">
        <span className="font-semibold">{label}</span>
        {children}
      </div>
    </div>
  );
}

function ReviewRow({ post, checked, toggle, pending, timeZone, overdue }: {
  post: WaitingPost;
  checked: boolean;
  toggle: () => void;
  pending: boolean;
  timeZone: string;
  overdue: boolean;
}) {
  const label = `approve-${post.id}`;
  return (
    <li className="flex min-w-0 items-start gap-2 py-4 sm:gap-3">
      <input
        type="checkbox"
        id={label}
        className="accent-primary mt-1 size-4 shrink-0 cursor-pointer"
        checked={checked}
        onChange={toggle}
        disabled={pending}
      />
      <Preview media={post.preview} />
      <div className="min-w-0 flex-1 space-y-1.5 [overflow-wrap:anywhere]">
        <label htmlFor={label} className={post.title ? "block cursor-pointer font-semibold" : "sr-only"}>
          {post.title || post.body.slice(0, 60) || post.client.name}
        </label>
        {post.body && <Caption body={post.body} />}
        {post.link && (
          <Extra icon={Link2} label="Link card">
            <Caption body={[post.link.url, post.link.title, post.link.description].filter(Boolean).join("\n")} />
          </Extra>
        )}
        {post.poll && (
          <Extra icon={BarChart3} label="Poll">
            <p>{post.poll.question}</p>
            <ul className="list-disc pl-4">{post.poll.options.map((option, i) => <li key={i}>{option}</li>)}</ul>
            {post.poll.duration && <p className="text-muted-foreground">Runs for {POLL_RUNS[post.poll.duration]}</p>}
          </Extra>
        )}
        {post.document && <Extra icon={FileText} label="Document"><p>{post.document}</p></Extra>}
        {post.firstComment && (
          <Extra icon={MessageSquare} label="First comment"><Caption body={post.firstComment} /></Extra>
        )}
        <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
            <span className="bg-muted-foreground size-2 shrink-0 rounded-full" style={{ backgroundColor: post.client.color ?? undefined }} />
            <span>{post.client.name}</span>
          </span>
          {post.accounts.map(({ platform, displayName, bodyOverride }, i) => (
            <div key={i} className="min-w-0 max-w-full">
              <span className="flex max-w-full items-center gap-1.5">
                <PlatformIcon platform={platform} brand className="size-3.5 shrink-0" />
                <span>
                  <span className="sr-only">{PLATFORM_META[platform].label} </span>
                  {displayName}
                  {platform === "YOUTUBE" && ` (${post.youtubePrivacy})`}
                </span>
              </span>
              {bodyOverride && <Caption body={bodyOverride} />}
            </div>
          ))}
        </div>
        {post.otherSettings.length > 0 && (
          <p className="text-muted-foreground text-xs">Also set: {post.otherSettings.join(" · ")}</p>
        )}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <time className="font-medium" dateTime={post.scheduledAt.toISOString()}>
            {format(post.scheduledAt, "EEE d MMM yyyy, h:mm a", { in: zoned(timeZone) })}
          </time>
          {post.mediaCount > 1 && <span className="text-muted-foreground">{post.mediaCount} files</span>}
          <Link
            href={`/composer?edit=${post.id}`}
            target="_blank"
            className="text-primary font-semibold hover:underline"
            aria-label={`Open ${post.title || post.client.name} in a new tab`}
          >
            Open post
          </Link>
        </div>
        {overdue && (
          <p className="text-standby-ink text-xs font-medium">Time has passed: goes out within a few minutes of approving</p>
        )}
        {post.sentTo.length > 0 && (
          <p className="text-standby-ink text-xs font-medium">
            Waiting for {post.sentTo.join(", ")} to approve. Tick it to approve it yourself.
          </p>
        )}
      </div>
    </li>
  );
}

export function ApproveAll({ waiting, timeZone, disabled }: {
  waiting?: WaitingList | null;
  timeZone: string;
  /** Another Queue action is still running. */
  disabled?: boolean;
}) {
  const [snapshot, setSnapshot] = useState<WaitingList | null>(null);
  const [selected, setSelected] = useState(new Set<string>());
  const [now, setNow] = useState(0);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    if (!snapshot) return;
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, [snapshot]);

  const list = snapshot ?? waiting;
  if (!list?.items.length) return null;
  const { items, total } = list;
  const overdue = items.filter((post) => selected.has(post.id) && post.scheduledAt.getTime() <= now).length;

  function toggle(id: string) {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  }

  function confirm() {
    if (!snapshot || pending || !selected.size) return;
    const selection = snapshot.items.filter((post) => selected.has(post.id))
      .map(({ id, hash, scheduledAt, sentTo }) => ({ id, hash, scheduledAt, sentTo }));
    startTransition(async () => {
      try {
        const result = await approveWaiting(selection);
        if (!result.ok) {
          toast.error(result.error);
          return;
        }
        const { approved, skipped, failed } = result.data;
        setSnapshot(null);
        const problems = [
          skipped === 1 && "1 was skipped because it changed since the list loaded. Open the list again to check it.",
          skipped > 1 && `${skipped} were skipped because they changed since the list loaded. Open the list again to check them.`,
          failed > 0 && `${failed} couldn't be saved. Try again.`,
        ].filter(Boolean);
        if (problems.length) {
          toast.warning(`${approved} approved. ${problems.join(" ")}`);
        } else {
          const one = approved === 1;
          let when = one ? "It goes out at its scheduled time." : "They go out at their scheduled times.";
          if (overdue === approved) when = `${one ? "It goes" : "They go"} out within a few minutes.`;
          else if (overdue) when = `${overdue} ${overdue === 1 ? "goes" : "go"} out within a few minutes, the rest at their scheduled times.`;
          toast.success(`${postCount(approved)} approved. ${when}`);
        }
      } catch {
        toast.error("Couldn't confirm the approvals. Reload the Queue to check.");
      }
    });
  }

  return (
    <Dialog
      open={!!snapshot}
      onOpenChange={(open) => {
        if (pending) return;
        setSnapshot(open ? list : null);
        if (open) {
          // A post someone outside was asked to approve is left for the person to tick.
          setSelected(new Set(items.filter((post) => !post.sentTo.length).map((post) => post.id)));
          setNow(Date.now());
        }
      }}
    >
      <div className="bg-standby/10 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-2.5 text-sm">
        <span>{postCount(total)} {total === 1 ? "is" : "are"} waiting for approval</span>
        <DialogTrigger disabled={disabled} render={<Button size="sm" />}>Approve all ({items.length})</DialogTrigger>
      </div>
      <DialogContent
        showCloseButton={!pending}
        className="max-h-[90dvh] grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden sm:max-w-2xl"
      >
        <DialogHeader className="pr-6">
          <DialogTitle>Posts waiting for approval</DialogTitle>
          <DialogDescription>
            Check the list, then approve. Ticked posts go out at the time shown.
            {total > items.length && ` Showing the first ${items.length} of ${total}.`}
          </DialogDescription>
        </DialogHeader>
        {/* relative: the screen-reader labels inside have to scroll and clip with the list. */}
        <ul className="relative min-h-0 divide-y overflow-y-auto border-y pr-1" aria-label="Posts waiting for approval">
          {items.map((post) => (
            <ReviewRow
              key={post.id}
              post={post}
              checked={selected.has(post.id)}
              toggle={() => toggle(post.id)}
              pending={pending}
              timeZone={timeZone}
              overdue={post.scheduledAt.getTime() <= now}
            />
          ))}
        </ul>
        <div>
          {overdue > 0 && (
            <p className="text-standby-ink mb-4 text-xs font-medium" role="status">
              {overdue === 1
                ? "1 post is past its time and goes out within a few minutes of approving."
                : `${overdue} posts are past their time and all go out within a few minutes of approving.`}
            </p>
          )}
          <DialogFooter className="flex-row flex-wrap justify-end" aria-busy={pending}>
            <Button variant="outline" disabled={pending} onClick={() => setSnapshot(null)}>Cancel</Button>
            <Button disabled={pending || selected.size === 0} onClick={confirm}>
              {pending && <Loader2 className="animate-spin" aria-hidden />}
              Approve {postCount(selected.size)}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
