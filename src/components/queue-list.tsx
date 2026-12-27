"use client";

import { retryYoutubeThumbnail } from "@/lib/actions";
import { useEffect, useMemo, useOptimistic, useReducer, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { format, isToday, isTomorrow } from "date-fns";
import { toast } from "sonner";
import { AnimatePresence, motion } from "framer-motion";
import type {
  ApprovalStatus,
  Platform,
  PostStatus,
  TargetStatus,
} from "@prisma/client";
import {
  addComment,
  deleteComment,
  deletePost,
  retryPost,
  setApproval,
} from "@/lib/actions";
import { unwrap } from "@/lib/action-result";
import { needsApproval } from "@/lib/calendar-shared";
import { nameOf, tellHowItWent, useLivePosts } from "@/lib/post-watch";
import { useOnline } from "@/lib/use-online";
import {
  ApprovalDecisionNote,
  ApprovalShareButton,
  type ApprovalDecisionLite,
  type ApprovalLinkLite,
} from "@/components/approval-share";
import { POST_FILTERS, PUBLISHED_MAX, PUBLISHED_PAGE, searchText, type PostFilter } from "@/lib/post-filters";
import { ApproveAll, type WaitingList } from "@/components/approve-all";
import { ReviewDetails } from "@/components/post-review";
import type { PostReview } from "@/lib/approvals";
import { zoned } from "@/lib/timezone";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  ClientMonogram,
  PlatformIcon,
  StatusBadge,
  StatusDot,
  PLATFORM_META,
} from "@/components/post-bits";
import { cn } from "@/lib/utils";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  MessageSquare,
  Pencil,
  RotateCw,
  Search,
  Send,
  Trash2,
  X,
} from "lucide-react";

interface TargetLite {
  id: string;
  platform: Platform;
  status: TargetStatus;
  error: string | null;
  enhancementError?: string | null;
  /** Its own thumbnail isn't on YouTube yet. */
  thumbnailPending?: boolean;
  permalink: string | null;
}
interface CommentLite {
  id: string;
  body: string;
  authorName: string;
  authorId: string;
  createdAt: string;
}
interface PostLite {
  id: string;
  body: string;
  status: PostStatus;
  /** Its status when the list was loaded, if it has gone out or failed since. The list keeps it in that place. */
  loadedAs?: PostStatus;
  approval: ApprovalStatus;
  createdVia: string;
  /** What the approver has to see; null when there's nothing to approve. */
  review: PostReview | null;
  approvalLinks: ApprovalLinkLite[];
  lastDecision: ApprovalDecisionLite | null;
  scheduledAt: string | null;
  clientName: string;
  clientColor: string | null;
  targets: TargetLite[];
  comments: CommentLite[];
}

/**
 * A change shown before the server confirms it. The queue applies it at once,
 * and drops it when the action settles: by then the page holds the server's
 * data (each action revalidates /queue), or, if the action failed, the post
 * as it was.
 */
type QueueChange =
  | { kind: "delete"; id: string }
  | { kind: "approval"; id: string; approval: ApprovalStatus }
  | { kind: "retry"; id: string }
  | { kind: "addComment"; id: string; comment: CommentLite }
  | { kind: "deleteComment"; commentId: string };

function applyChange(posts: PostLite[], change: QueueChange): PostLite[] {
  switch (change.kind) {
    case "delete":
      return posts.filter((p) => p.id !== change.id);
    case "approval":
      return posts.map((p) => (p.id === change.id ? { ...p, approval: change.approval } : p));
    case "retry":
      // What retryPost does first: the post goes out now, and its failed
      // accounts go back on standby.
      return posts.map((p) =>
        p.id === change.id
          ? {
              ...p,
              status: "PUBLISHING",
              loadedAs: undefined,
              scheduledAt: new Date().toISOString(),
              targets: p.targets.map((t) =>
                t.status === "FAILED" ? { ...t, status: "SCHEDULED", error: null } : t,
              ),
            }
          : p,
      );
    case "addComment":
      return posts.map((p) =>
        p.id === change.id ? { ...p, comments: [...p.comments, change.comment] } : p,
      );
    case "deleteComment":
      return posts.map((p) =>
        p.comments.some((c) => c.id === change.commentId)
          ? { ...p, comments: p.comments.filter((c) => c.id !== change.commentId) }
          : p,
      );
  }
}

const FILTERS = POST_FILTERS;
type Filter = PostFilter;

const FILTER_LABEL: Record<Filter, string> = {
  ALL: "All",
  DRAFT: "Drafts",
  SCHEDULED: "Scheduled",
  PUBLISHING: "Publishing",
  PUBLISHED: "Published",
  PARTIAL: "Partial",
  FAILED: "Failed",
};

type DateCtx = { in: ReturnType<typeof zoned> };

type QueueRow =
  | { kind: "header"; key: string; title: string; hint: string; tone: string; count: number }
  | { kind: "post"; post: PostLite; timeOnly: boolean };

/** The status that says where a tab shows a post. Under the one it was loaded with it stays, so that nothing moves by itself. */
const placeIn = (tab: Filter, p: PostLite) =>
  p.loadedAs && (tab === "ALL" || tab === p.loadedAs) ? p.loadedAs : p.status;

function needsAttention(status: PostStatus, approval: ApprovalStatus) {
  return status === "FAILED" || status === "PARTIAL" || needsApproval({ status, approval });
}

const byTime = (dir: 1 | -1) => (a: PostLite, b: PostLite) =>
  dir * ((a.scheduledAt ? Date.parse(a.scheduledAt) : Infinity) -
    (b.scheduledAt ? Date.parse(b.scheduledAt) : Infinity));

/**
 * The queue as sections, in the order a manager works through them: what
 * needs them, then what's going out (day by day, soonest first), drafts, and
 * what already went out (latest first). Drafts keep the incoming order,
 * which is newest first. Only the published posts may not all be here, so
 * their number comes separately.
 */
function arrangeQueue(posts: PostLite[], tab: Filter, ctx: DateCtx, publishedTotal: number): QueueRow[] {
  const rows: QueueRow[] = [];
  const at = (p: PostLite) => placeIn(tab, p);
  const add = (
    key: string,
    title: string,
    hint: string,
    tone: string,
    list: PostLite[],
    timeOnly = false,
    count = list.length,
  ) => {
    if (!list.length) return;
    rows.push({ kind: "header", key, title, hint, tone, count });
    for (const post of list) rows.push({ kind: "post", post, timeOnly });
  };

  const attention = posts.filter((p) => needsAttention(at(p), p.approval));
  const rest = posts.filter((p) => !needsAttention(at(p), p.approval));
  // "Post now" can be PUBLISHING without a time; it belongs under today.
  const upcoming = rest
    .filter((p) => (at(p) === "SCHEDULED" && p.scheduledAt) || at(p) === "PUBLISHING")
    .sort(byTime(1));

  add(
    "attention",
    "Needs attention",
    "Failed, partly sent, or waiting on approval",
    "text-fault",
    [...attention].sort(
      (a, b) =>
        Number(at(b) === "FAILED" || at(b) === "PARTIAL") -
          Number(at(a) === "FAILED" || at(a) === "PARTIAL") || byTime(1)(a, b),
    ),
  );

  const today = format(new Date(), "yyyy-MM-dd", ctx);
  const days = new Map<string, PostLite[]>();
  for (const p of upcoming) {
    const key = p.scheduledAt ? format(new Date(p.scheduledAt), "yyyy-MM-dd", ctx) : today;
    // Still on standby after its day has passed, e.g. while publishing was paused.
    const late = key < today && (p.status === "SCHEDULED" || p.status === "PUBLISHING");
    const bucket = late ? "overdue" : key;
    days.set(bucket, [...(days.get(bucket) ?? []), p]);
  }
  for (const [key, list] of days) {
    const d = list[0].scheduledAt ? new Date(list[0].scheduledAt) : new Date();
    const date = format(d, "EEE d MMM", ctx);
    if (key === "overdue") {
      add("overdue", "Overdue", "Still on standby past its time", "text-standby", list);
    } else if (isToday(d, ctx)) {
      add(key, "Today", date, "text-standby", list, true);
    } else if (isTomorrow(d, ctx)) {
      add(key, "Tomorrow", date, "text-standby", list, true);
    } else {
      add(key, date, "", "text-standby", list, true);
    }
  }

  add(
    "drafts",
    "Drafts",
    "Not scheduled to go out",
    "text-muted-foreground/50",
    rest.filter((p) => at(p) === "DRAFT" || (at(p) === "SCHEDULED" && !p.scheduledAt)),
  );
  add(
    "published",
    "Published",
    "Latest first",
    "text-live",
    rest.filter((p) => at(p) === "PUBLISHED").sort(byTime(-1)),
    false,
    publishedTotal,
  );
  return rows;
}

/** This page's address with one parameter changed. The rest stays: another `status` would start the list over. */
function addressWith(param: "published" | "q", value: string): string {
  const url = new URL(window.location.href);
  if (value) url.searchParams.set(param, value);
  else url.searchParams.delete(param);
  return `${url.pathname}${url.search}`;
}

const approvalMeta: Record<
  ApprovalStatus,
  { label: string; className: string } | null
> = {
  APPROVED: null,
  PENDING: {
    label: "In review",
    className: "text-standby-ink bg-standby/12",
  },
  CHANGES_REQUESTED: {
    label: "Changes requested",
    className: "text-fault-ink bg-fault/10",
  },
};

export function QueueList({
  posts: serverPosts,
  counts: serverCounts,
  published,
  search,
  moreMatches,
  initialFilter = "ALL",
  currentUserId,
  currentUserName,
  timeZone,
  waiting,
}: {
  posts: PostLite[];
  /** Of every post, loaded or not. */
  counts: Record<Filter, number>;
  /** How many of the latest published posts are loaded, at most. */
  published: number;
  /** The search these posts are for, and how many published matches aren't loaded. */
  search: string;
  moreMatches: number;
  initialFilter?: Filter;
  currentUserId: string;
  /** Shown on a note while it's being saved. */
  currentUserName: string;
  timeZone: string;
  waiting?: WaitingList | null;
}) {
  const router = useRouter();
  const asItStands = useLivePosts(serverPosts);
  const livePosts = useMemo(
    () =>
      serverPosts.map((p) => {
        const now = asItStands(p);
        return now.status === p.status ? now : { ...now, loadedAs: p.status };
      }),
    [serverPosts, asItStands],
  );
  // Every action below shows its result at once (see QueueChange).
  const [posts, applyOptimistic] = useOptimistic(livePosts, applyChange);
  const ctx = useMemo(() => ({ in: zoned(timeZone) }), [timeZone]);
  const [filter, setFilter] = useState<Filter>(initialFilter);
  const [query, setQuery] = useState(search);
  const online = useOnline();
  const [pending, startTransition] = useTransition();
  // Apart from the actions, so their buttons stay usable while more posts load.
  const [loading, startLoading] = useTransition();
  // The post that is asked about stays while the dialog closes.
  const [toDelete, setToDelete] = useState<{ post: PostLite; asking: boolean } | null>(null);
  const closeDialog = () => setToDelete((d) => d && { ...d, asking: false });
  const [openComments, setOpenComments] = useState<Set<string>>(new Set());
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  // A card that has faded out can bring back the list from just before the newest one. So the newest is drawn again then.
  const [, drawAgain] = useReducer((n: number) => n + 1, 0);

  // The database's numbers, moved by what an action shows early and by the posts that went out since.
  const counts = useMemo(() => {
    const c = { ...serverCounts };
    for (const p of serverPosts) {
      c.ALL--;
      c[p.status]--;
    }
    for (const p of posts) {
      c.ALL++;
      c[p.status]++;
    }
    return c;
  }, [serverCounts, serverPosts, posts]);

  const typed = searchText(query);
  const q = typed.toLowerCase();
  const shown = posts.filter(
    (p) =>
      (filter === "ALL" || placeIn(filter, p) === filter) &&
      (!q ||
        p.body.toLowerCase().includes(q) ||
        p.clientName.toLowerCase().includes(q)),
  );
  const allLoaded = serverPosts.length === serverCounts.ALL;
  const withPublished = filter === "ALL" || filter === "PUBLISHED";
  const searching = withPublished && !allLoaded && q !== "" && typed !== search;
  const shownPublished = shown.filter((p) => p.status === "PUBLISHED").length;
  const publishedTotal = q ? shownPublished + (typed === search ? moreMatches : 0) : counts.PUBLISHED;
  const rows = arrangeQueue(shown, filter, ctx, publishedTotal);

  // What the end of the list says about the published ones.
  const more = withPublished && !searching && publishedTotal > shownPublished;
  let note = "";
  if (searching) {
    note = !online
      ? "You're offline. Older posts are searched once you're connected again."
      : pending && !loading
        ? "Older posts are searched when the last change is done."
        : "Searching older posts…";
  } else if (more) {
    note = `Showing ${shownPublished} of ${publishedTotal} published posts`;
    if (published >= PUBLISHED_MAX) note += ". Search to find older ones.";
    else if (!online) note += ". You're offline.";
  } else if (withPublished && shownPublished > PUBLISHED_PAGE) {
    note = `Showing all ${shownPublished} published posts`;
  }

  // The list above is filtered at once; this asks the server for the published
  // posts that aren't loaded. Not during an action: a navigation drops its result.
  const nothingToAsk = typed === search || (allLoaded && !search);
  useEffect(() => {
    if (nothingToAsk || pending || loading || !online) return;
    const timer = setTimeout(
      () => startLoading(() => router.replace(addressWith("q", typed), { scroll: false })),
      300,
    );
    return () => clearTimeout(timer);
  }, [typed, nothingToAsk, pending, loading, online, router]);

  function when(iso: string) {
    const d = new Date(iso);
    return {
      day: isToday(d, ctx)
        ? "Today"
        : isTomorrow(d, ctx)
          ? "Tomorrow"
          : format(d, "EEE d MMM", ctx),
      time: format(d, "h:mm a", ctx),
    };
  }

  function toggleComments(id: string) {
    setOpenComments((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  // The actions revalidate /queue, so their response carries the fresh list:
  // no router.refresh() (a second round trip) after them.
  function onApproval(id: string, approval: ApprovalStatus, ok: string, hash?: string) {
    startTransition(async () => {
      applyOptimistic({ kind: "approval", id, approval });
      try {
        unwrap(await setApproval(id, approval, hash));
        toast.success(ok);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Failed");
        // Refused: most likely the post changed, so show how it is now.
        router.refresh();
      }
    });
  }

  function onAddComment(id: string) {
    const body = (drafts[id] ?? "").trim();
    if (!body) return;
    setDrafts((d) => ({ ...d, [id]: "" }));
    startTransition(async () => {
      applyOptimistic({
        kind: "addComment",
        id,
        comment: {
          id: `pending-${Date.now()}`,
          body,
          authorName: currentUserName,
          authorId: currentUserId,
          createdAt: new Date().toISOString(),
        },
      });
      try {
        await addComment(id, body);
      } catch (e) {
        // Give the note back, unless they've started another.
        setDrafts((d) => (d[id] ? d : { ...d, [id]: body }));
        toast.error(e instanceof Error ? e.message : "Failed to comment");
      }
    });
  }

  function onDeleteComment(id: string) {
    startTransition(async () => {
      applyOptimistic({ kind: "deleteComment", commentId: id });
      try {
        await deleteComment(id);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Failed");
      }
    });
  }

  // The post is sent after the answer: the row shows "Publishing" until useLivePosts hears more.
  function onRetry(post: PostLite) {
    startTransition(async () => {
      applyOptimistic({ kind: "retry", id: post.id });
      try {
        unwrap(await retryPost(post.id));
        toast.success("Trying the failed accounts again…");
        tellHowItWent(post.id, post.body);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Retry failed");
      }
    });
  }
  function onDelete() {
    if (!toDelete?.asking) return;
    const { id } = toDelete.post;
    closeDialog();
    startTransition(async () => {
      applyOptimistic({ kind: "delete", id });
      try {
        unwrap(await deletePost(id));
        toast.success("Deleted");
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Delete failed");
      }
    });
  }

  return (
    <div className="space-y-5">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-3">
        <div
          className="scrollbar-none bg-muted -mx-1 flex max-w-full items-center gap-0.5 overflow-x-auto rounded-xl p-1 sm:mx-0"
          role="tablist"
          aria-label="Filter by status"
        >
          {FILTERS.map((f) => {
            const active = filter === f;
            const n = counts[f] ?? 0;
            return (
              <button
                key={f}
                role="tab"
                aria-selected={active}
                onClick={() => setFilter(f)}
                className={cn(
                  "relative flex h-8 shrink-0 items-center gap-2 rounded-lg px-3 text-[0.8125rem] font-medium transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/30",
                  active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                  !active && n === 0 && f !== "ALL" && "opacity-55",
                )}
              >
                {active && (
                  <motion.span
                    layoutId="queue-filter"
                    className="bg-card absolute inset-0 rounded-lg shadow-[0_0_0_1px_var(--border),0_1px_2px_0_rgb(20_20_40/0.06)]"
                    transition={{ type: "spring", stiffness: 500, damping: 40 }}
                  />
                )}
                {f !== "ALL" && <StatusDot status={f} className="relative" />}
                <span className="relative">{FILTER_LABEL[f]}</span>
                <span className="text-muted-foreground relative font-mono text-[0.6875rem] tabular-nums">
                  {n}
                </span>
              </button>
            );
          })}
        </div>
        <div className="relative ml-auto w-full sm:w-64">
          <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search posts or clients"
            aria-label="Search posts or clients"
            className="pl-9"
          />
        </div>
      </div>

      <ApproveAll waiting={waiting} timeZone={timeZone} disabled={pending} />

      {shown.length === 0 && !searching ? (
        <div className="bg-card relative overflow-hidden rounded-2xl border px-6 py-20 text-center">
          <div
            aria-hidden
            className="bg-grid pointer-events-none absolute inset-0 mask-[radial-gradient(ellipse_at_center,black,transparent_70%)]"
          />
          <p className="headline relative text-2xl">
            {q ? (
              <>
                No match for <em>&ldquo;{query}&rdquo;</em>
              </>
            ) : (
              <>
                Nothing <em>here.</em>
              </>
            )}
          </p>
          <p className="text-muted-foreground relative mt-2 text-sm">
            {q
              ? "Try a client name or a word from the caption."
              : filter === "FAILED"
                ? `No failed posts. ${counts.PUBLISHING ? `Going out right now: ${counts.PUBLISHING}.` : "Everything went out as planned."}`
                : "Posts you write show up here."}
          </p>
          {!q && (
            <Button render={<Link href="/composer" />} className="relative mt-5">
              Write a post
            </Button>
          )}
        </div>
      ) : (
        <ul className="space-y-3">
          <AnimatePresence initial={false} onExitComplete={drawAgain}>
            {rows.map((row) => {
              if (row.kind === "header") {
                return (
                  <li
                    key={`h-${row.key}`}
                    className="flex items-center gap-2.5 pt-5 pb-0.5 first:pt-0"
                  >
                    <span className={cn("tally size-1.5", row.tone)} />
                    <h2 className="text-[0.8125rem] font-semibold tracking-tight">
                      {row.title}
                    </h2>
                    <span className="text-muted-foreground font-mono text-[0.6875rem] tabular-nums">
                      {row.count}
                    </span>
                    <span aria-hidden className="bg-border h-px flex-1" />
                    {row.hint && (
                      <span className="label-caps hidden sm:inline">{row.hint}</span>
                    )}
                  </li>
                );
              }
              const { post, timeOnly } = row;
              const t = post.scheduledAt ? when(post.scheduledAt) : null;
              const err = post.targets.find((x) => x.error)?.error;
              const editable =
                post.status === "DRAFT" || post.status === "SCHEDULED";
              const commentsOpen = openComments.has(post.id);
              return (
                <motion.li
                  key={post.id}
                  layout
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.98 }}
                  transition={{ duration: 0.2 }}
                  className="bg-card overflow-hidden rounded-2xl border shadow-[0_1px_2px_0_rgb(20_20_40/0.04)]"
                >
                  {err && (
                    <div className="text-fault-ink bg-fault/[0.07] border-fault/15 flex items-start gap-2 border-b px-5 py-2.5 text-xs">
                      <AlertTriangle className="mt-px size-3.5 shrink-0" />
                      <span className="leading-relaxed">{err}</span>
                    </div>
                  )}
                  <div className="grid gap-4 p-5 sm:grid-cols-[7.5rem_1fr]">
                    {/* Time column */}
                    <div className="flex items-center gap-3 sm:block">
                      {t && timeOnly ? (
                        // The section header already says which day.
                        <div className="font-mono text-[0.8125rem] font-medium tracking-wide tabular-nums uppercase">
                          {t.time}
                        </div>
                      ) : t ? (
                        <>
                          <div className="font-mono text-[0.6875rem] tracking-wide uppercase">
                            {t.day}
                          </div>
                          <div className="text-muted-foreground font-mono text-[0.6875rem] tracking-wide uppercase sm:mt-0.5">
                            {t.time}
                          </div>
                        </>
                      ) : (
                        <div className="text-muted-foreground font-mono text-[0.6875rem] tracking-wide uppercase">
                          Unscheduled
                        </div>
                      )}
                      <StatusBadge status={post.status} className="ml-auto sm:mt-3 sm:ml-0" />
                    </div>

                    {/* Body */}
                    <div className="min-w-0">
                      <div className="flex items-center gap-2.5">
                        <ClientMonogram
                          name={post.clientName}
                          color={post.clientColor}
                          className="size-7 rounded-lg text-[0.625rem]"
                        />
                        <span className="truncate text-sm font-semibold">
                          {post.clientName}
                        </span>
                        {needsApproval(post) && (
                          <span
                            className={cn(
                              "rounded-md px-1.5 py-0.5 text-[0.6875rem] font-medium",
                              approvalMeta[post.approval]!.className,
                            )}
                          >
                            {approvalMeta[post.approval]!.label}
                          </span>
                        )}
                        {post.createdVia !== "app" && (
                          <span className="bg-muted text-muted-foreground rounded-md px-1.5 py-0.5 text-[0.6875rem] font-medium">
                            {post.createdVia === "connector" ? "AI draft" : "Via API"}
                          </span>
                        )}
                      </div>

                      {post.review ? (
                        <ReviewDetails review={post.review} />
                      ) : (
                        <p className="mt-3 line-clamp-4 text-[0.9375rem] leading-relaxed wrap-break-word whitespace-pre-wrap">
                          {post.body}
                        </p>
                      )}
                      <ApprovalDecisionNote decision={post.lastDecision} />

                      <div className="mt-4 flex flex-wrap items-center gap-2">
                        {post.targets.map((tg, i) => (
                          <span
                            key={tg.id}
                            className="bg-background flex h-7 max-w-full items-center gap-1.5 rounded-lg px-2 text-xs shadow-[0_0_0_1px_var(--border)]"
                            title={tg.error ?? tg.status.toLowerCase()}
                          >
                            <PlatformIcon platform={tg.platform} brand className="size-3.5" />
                            <StatusDot status={tg.status} />
                            {tg.permalink ? (
                              <a
                                href={tg.permalink}
                                target="_blank"
                                rel="noreferrer"
                                className="hover:text-primary inline-flex items-center gap-0.5 self-stretch font-medium"
                              >
                                View <ArrowUpRight className="size-3" />
                              </a>
                            ) : (
                              <span className="text-muted-foreground truncate">
                                {PLATFORM_META[tg.platform].label}
                                {/* Same order as targets: both come from one read. */}
                                {post.review && ` · ${post.review.accounts[i]?.displayName}`}
                              </span>
                            )}
                            {/* On its own, so a long channel name never cuts it off. */}
                            {post.review && tg.platform === "YOUTUBE" && (
                              <span className="text-muted-foreground shrink-0">· {post.review.youtubePrivacy}</span>
                            )}
                          </span>
                        ))}
                      </div>
                    </div>
                  </div>

                  {post.targets.filter((t) => t.thumbnailPending && t.status === "PUBLISHED").map((t) => <div key={t.id} className="border-t px-4 py-3 text-xs"><p className="text-muted-foreground">YouTube thumbnail: {t.enhancementError || "waiting for processing and the next publishing check"}</p>{t.enhancementError && <Button size="xs" variant="outline" disabled={pending} className="mt-2" onClick={() => startTransition(async () => { try { unwrap(await retryYoutubeThumbnail(t.id)); toast.success("Thumbnail queued for the next check"); router.refresh(); } catch (e) { toast.error(e instanceof Error ? e.message : "Could not retry."); } })}>Retry thumbnail only</Button>}</div>)}
                  {/* Action strip */}
                  <div className="bg-muted/35 flex flex-wrap items-center gap-1 border-t px-3 py-2">
                    {editable &&
                      (post.approval === "APPROVED" ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={pending}
                          onClick={() =>
                            onApproval(post.id, "PENDING", "Sent for approval")
                          }
                        >
                          Send for approval
                        </Button>
                      ) : (
                        <>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={pending || !post.review}
                            className="text-live-ink"
                            onClick={() =>
                              onApproval(post.id, "APPROVED", "Approved", post.review?.hash)
                            }
                          >
                            <Check /> Approve
                          </Button>
                          {post.approval === "PENDING" && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={pending}
                              onClick={() =>
                                onApproval(
                                  post.id,
                                  "CHANGES_REQUESTED",
                                  "Changes requested",
                                )
                              }
                            >
                              <X /> Request changes
                            </Button>
                          )}
                        </>
                      ))}
                    {editable && (
                      <ApprovalShareButton postId={post.id} links={post.approvalLinks} disabled={pending} />
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label="Toggle comments"
                      aria-expanded={commentsOpen}
                      onClick={() => toggleComments(post.id)}
                      className={cn(commentsOpen && "bg-accent")}
                    >
                      <MessageSquare />
                      {post.comments.length > 0 ? post.comments.length : "Note"}
                    </Button>
                    <div className="ml-auto flex gap-1">
                      {editable && (
                        <Button
                          render={<Link href={`/composer?edit=${post.id}`} />}
                          size="sm"
                          variant="ghost"
                        >
                          <Pencil /> Edit
                        </Button>
                      )}
                      {(post.status === "FAILED" ||
                        post.status === "PARTIAL") && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={pending}
                          onClick={() => onRetry(post)}
                        >
                          <RotateCw /> Retry
                        </Button>
                      )}
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        disabled={pending}
                        onClick={() => setToDelete({ post, asking: true })}
                        aria-label="Delete post"
                        className="hover:text-destructive"
                      >
                        <Trash2 />
                      </Button>
                    </div>
                  </div>

                  <AnimatePresence initial={false}>
                    {commentsOpen && (
                      <motion.div
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: "auto", opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        className="overflow-hidden"
                      >
                        <div className="space-y-4 border-t px-5 py-4">
                          {post.comments.length === 0 ? (
                            <p className="text-muted-foreground text-xs">
                              No notes yet. Leave one for your team or the
                              approver.
                            </p>
                          ) : (
                            <ol className="space-y-3">
                              {post.comments.map((c) => (
                                <li key={c.id} className="flex gap-3 text-sm">
                                  <span className="bg-muted text-muted-foreground grid size-7 shrink-0 place-items-center rounded-full font-mono text-[0.625rem] font-semibold uppercase">
                                    {c.authorName.slice(0, 2)}
                                  </span>
                                  <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-2">
                                      <span className="font-medium">
                                        {c.authorName}
                                      </span>
                                      <span className="text-muted-foreground font-mono text-[0.6875rem]">
                                        {format(
                                          new Date(c.createdAt),
                                          "d MMM, h:mm a",
                                          ctx,
                                        )}
                                      </span>
                                      {/* Not while it's still being saved: it has no id yet. */}
                                      {c.authorId === currentUserId && !c.id.startsWith("pending-") && (
                                        <button
                                          type="button"
                                          aria-label="Delete comment"
                                          className="text-muted-foreground hover:text-destructive -m-1 ml-auto p-1"
                                          onClick={() => onDeleteComment(c.id)}
                                        >
                                          <X className="size-3.5" />
                                        </button>
                                      )}
                                    </div>
                                    <p className="text-muted-foreground mt-0.5 wrap-break-word whitespace-pre-wrap">
                                      {c.body}
                                    </p>
                                  </div>
                                </li>
                              ))}
                            </ol>
                          )}
                          <div className="flex gap-2">
                            <Input
                              value={drafts[post.id] ?? ""}
                              aria-label="Add a note"
                              onChange={(e) =>
                                setDrafts((d) => ({
                                  ...d,
                                  [post.id]: e.target.value,
                                }))
                              }
                              placeholder="Add a note…"
                              onKeyDown={(e) =>
                                e.key === "Enter" && onAddComment(post.id)
                              }
                            />
                            <Button
                              size="icon"
                              disabled={pending || !(drafts[post.id] ?? "").trim()}
                              onClick={() => onAddComment(post.id)}
                              aria-label="Add comment"
                            >
                              <Send />
                            </Button>
                          </div>
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </motion.li>
              );
            })}
          </AnimatePresence>
        </ul>
      )}
      <div className="text-muted-foreground flex flex-wrap items-center justify-center gap-3 pt-1 text-xs">
        {/* Always there: a screen reader only says what changes in an element it knows. */}
        <p role="status">{note}</p>
        {more && published < PUBLISHED_MAX && (
          <Button
            variant="outline"
            size="sm"
            className="data-disabled:opacity-50"
            disabled={pending || loading || !online}
            // Or the next Tab would start from the top of the page.
            focusableWhenDisabled
            onClick={() =>
              startLoading(() =>
                router.replace(addressWith("published", String(published + PUBLISHED_PAGE)), { scroll: false }),
              )
            }
          >
            Show more
          </Button>
        )}
      </div>

      <Dialog
        open={Boolean(toDelete?.asking)}
        onOpenChange={(o) => !o && closeDialog()}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete this post?</DialogTitle>
            {/* Its name, because the list may have moved on: a post that just went out comes in on top. */}
            {toDelete?.post.body.trim() && <p className="text-sm font-medium wrap-break-word">{nameOf(toDelete.post.body)}</p>}
            <DialogDescription>
              This can&apos;t be undone. Anything already published stays live
              on the platform.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={closeDialog}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={onDelete} disabled={pending}>
              <Trash2 /> Delete post
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
