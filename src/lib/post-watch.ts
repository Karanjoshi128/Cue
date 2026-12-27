"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type { ApprovalStatus, PostStatus, TargetStatus } from "@prisma/client";
import { toast } from "sonner";
import { STATUS_IDS_MAX } from "@/lib/post-filters";

// "Post now" and Retry answer before the post is sent, and a video can take
// minutes. This asks how it went: in place, for the posts a list shows as
// going out, and with a message for whoever pressed the button. The list isn't
// loaded again when a post is out or has failed, so nothing moves under a
// pointer or loses what someone is typing.

const FIRST_MS = 3_000;
const SLOWEST_MS = 30_000;
/** Longer than a post's three tries, five minutes apart, can take. */
const WATCH_MS = 45 * 60_000;

interface TargetNow {
  id: string;
  status: TargetStatus;
  error: string | null;
  permalink: string | null;
}
/** How a post stands right now. */
export interface PostNow {
  id: string;
  status: PostStatus;
  approval: ApprovalStatus;
  targets: TargetNow[];
}
/** What GET /api/posts/status says: the posts that are in the workspace this browser is in. */
export interface StatusAnswer {
  workspaceId: string;
  posts: PostNow[];
}

interface Watch {
  id: string;
  tell: (post: PostNow | null) => void;
  until: number;
  workspaceId?: string;
}
const watches = new Set<Watch>();
let wait = FIRST_MS;
let timer: ReturnType<typeof setTimeout> | undefined;
let asking = false;
/** It was time to ask, but nobody was looking or there was no connection. */
let paused = false;

/**
 * Asks every few seconds how a post stands, and tells: null if it's gone. Ends
 * once the post isn't going out any more. The function returned ends it before.
 */
export function watchPost(id: string, tell: Watch["tell"], firstAfter = FIRST_MS): () => void {
  const watch = { id, tell, until: Date.now() + WATCH_MS };
  if (!watches.size) {
    document.addEventListener("visibilitychange", goOn);
    window.addEventListener("online", goOn);
  }
  watches.add(watch);
  wait = firstAfter;
  askLater();
  return () => end(watch);
}

function end(watch: Watch) {
  if (!watches.delete(watch) || watches.size) return;
  clearTimeout(timer);
  paused = false;
  document.removeEventListener("visibilitychange", goOn);
  window.removeEventListener("online", goOn);
}

function askLater() {
  clearTimeout(timer);
  timer = setTimeout(ask, wait);
}

function goOn() {
  if (paused) void ask();
}

/** One question for everyone who watches something. */
async function ask() {
  if (asking) return;
  paused = document.hidden || !navigator.onLine;
  if (paused) return;
  for (const watch of [...watches]) if (Date.now() > watch.until) end(watch);
  const ids = [...new Set([...watches].map((w) => w.id))].slice(0, STATUS_IDS_MAX);
  if (!ids.length) return;
  const asked = [...watches].filter((w) => ids.includes(w.id));
  asking = true;
  const answer = await statusOf(ids);
  asking = false;
  for (const watch of asked) {
    if (answer === "signed out") end(watch);
    if (typeof answer === "string" || !watches.has(watch)) continue;
    const post = answer.posts.find((p) => p.id === watch.id) ?? null;
    // Not gone: another tab went to another workspace, and may come back.
    if (!post && watch.workspaceId && watch.workspaceId !== answer.workspaceId) continue;
    watch.workspaceId = answer.workspaceId;
    if (post?.status !== "PUBLISHING") end(watch);
    watch.tell(post);
  }
  wait = Math.min(Math.max(wait * 1.4, FIRST_MS), SLOWEST_MS);
  if (watches.size) askLater();
}

async function statusOf(ids: string[]): Promise<StatusAnswer | "signed out" | "no answer"> {
  try {
    const res = await fetch(`/api/posts/status?ids=${ids}`, { signal: AbortSignal.timeout(20_000) });
    if (res.status === 401) return "signed out";
    return res.ok ? ((await res.json()) as StatusAnswer) : "no answer";
  } catch {
    return "no answer";
  }
}

interface ListedPost {
  id: string;
  status: PostStatus;
  targets: TargetNow[];
}

/**
 * For a list of posts: what each one looks like now, if it was going out when
 * the list was loaded. Only for the very objects in `loaded`. One the screen
 * has changed itself since, with Retry for example, is newer than any answer.
 */
export function useLivePosts<P extends ListedPost>(loaded: P[]): (post: P) => P {
  const router = useRouter();
  const [now, setNow] = useState<ReadonlyMap<P, P>>(new Map());
  useEffect(() => {
    const ends = loaded
      .filter((post) => post.status === "PUBLISHING")
      .map((post) =>
        watchPost(
          post.id,
          (found) => {
            // Deleted, or taken back before it went out: to be approved again, for example. That's more than another status.
            if (!found || found.status === "DRAFT" || found.status === "SCHEDULED") return router.refresh();
            setNow((all) => new Map(all).set(post, asFound(post, found)));
          },
          // The page may have been loaded ahead of the click, up to 30 seconds ago.
          0,
        ),
      );
    return () => ends.forEach((stop) => stop());
  }, [loaded, router]);
  return useCallback((post) => now.get(post) ?? post, [now]);
}

/** The post as it stands now, without the accounts that were disconnected since. */
export function asFound<P extends ListedPost>(post: P, found: PostNow): P {
  return {
    ...post,
    status: found.status,
    targets: post.targets.flatMap((t) => found.targets.filter((f) => f.id === t.id).map((f) => ({ ...t, ...f }))),
  };
}

/** What a message calls a post: its first line, cut if it's long. */
export function nameOf(text: string): string {
  const line = Array.from(text.trim().split("\n")[0]); // whole characters: an emoji is two in a string
  return line.length > 60 ? `${line.slice(0, 60).join("").trimEnd()}…` : line.join("");
}

/** The post that the calendar's panel shows, with its status and the reason. */
let openPost = "";
const problem = (id: string) => `problem-${id}`;

/** For that panel. A message about a problem stays for a while, and would lie on its buttons: none comes, and one that is there goes. */
export function useOpenPost(id: string) {
  useEffect(() => {
    openPost = id;
    toast.dismiss(problem(id));
    return () => {
      openPost = "";
    };
  }, [id]);
}

/** Tells whoever just pressed "Post now" or Retry how it went, on whichever page they are by then. `text` is the post's. */
export function tellHowItWent(id: string, text: string) {
  const name = nameOf(text);
  let warned = false;
  watchPost(id, (post) => {
    if (!post) return;
    if (post.status === "PUBLISHED") return void toast.success("Published", { description: name });
    if (openPost === id) return;
    const error = post.targets.find((t) => t.error)?.error;
    // Some platforms send half a page. All of it is on the post, in the Queue and the calendar.
    const why = { id: problem(id), description: error ? `${name}\n${error}` : name, descriptionClassName: "whitespace-pre-line line-clamp-4", duration: 12_000 };
    if (post.status === "FAILED") toast.error("Couldn't publish", why);
    else if (post.status === "PARTIAL") toast.error("Didn't go out everywhere", why);
    else if (post.status === "PUBLISHING" && error && !warned) {
      warned = true;
      // Not "it isn't out yet": another account may have it, and a platform that didn't answer may too.
      toast.warning("Something went wrong. Cue tries again in a few minutes.", why);
    } else if (post.status === "SCHEDULED" && post.approval !== "APPROVED") {
      toast.warning("It changed after it was approved. It goes out once it's approved again.", { ...why, description: name });
    }
  });
}
