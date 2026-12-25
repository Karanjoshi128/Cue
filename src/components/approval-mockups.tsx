"use client";

import { useState } from "react";
import type { Platform } from "@prisma/client";
import {
  Bell,
  Bookmark,
  ChevronLeft,
  ChevronRight,
  FileText,
  Globe,
  Heart,
  Home,
  Link2,
  Menu,
  MessageCircle,
  MoreHorizontal,
  Pin,
  Repeat2,
  Search,
  Send,
  ThumbsUp,
} from "lucide-react";
import { PlatformIcon, PLATFORM_META } from "@/components/post-bits";
import { POLL_RUNS } from "@/components/post-review";
import { cn } from "@/lib/utils";

// Look-alikes of each network for the approval page. Only the post under
// review is real; Cue's logo sits where the network's would and everything
// else is a loading skeleton, so it reads as "your post, in place" without
// copying anyone's branding. Colours are fixed (light), like the apps.
//
// The layout follows the reviewer's screen, like the networks do: the phone
// app on a phone (edge to edge), the tablet layout on a tablet, and the
// desktop site inside a browser window on a computer. Breakpoints: sm = tablet,
// lg = desktop.

export interface MockPost {
  platform: Platform;
  name: string;
  handle: string;
  color: string | null;
  body: string;
  title?: string;
  privacy?: string;
  images: string[];
  videoUrl?: string;
  coverUrl?: string;
  documentTitle?: string;
  documentUrl?: string;
  link?: { url: string; title?: string; description?: string };
  poll?: { question: string; options: string[]; duration?: string };
  firstComment?: string;
}

/**
 * One tab per network when the post goes to more than one. Bleeds to the
 * screen edges on a phone, so the parent shouldn't pad it there.
 */
export function PlatformMockups({ posts }: { posts: MockPost[] }) {
  const [active, setActive] = useState(0);
  const post = posts[Math.min(active, posts.length - 1)];
  return (
    <div className="space-y-3">
      {posts.length > 1 && (
        <div className="px-5 sm:px-0">
          <div role="tablist" aria-label="Network" className="bg-muted inline-flex flex-wrap gap-1 rounded-xl p-1">
            {posts.map((p, i) => (
              <button
                key={i}
                type="button"
                role="tab"
                aria-selected={i === active}
                onClick={() => setActive(i)}
                className={cn(
                  "inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors",
                  i === active ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <PlatformIcon platform={p.platform} brand className="size-4" />
                {PLATFORM_META[p.platform].label}
                <span className="text-muted-foreground hidden font-normal sm:inline">{p.handle}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      {post.platform === "YOUTUBE" ? (
        <YouTubeScreen post={post} />
      ) : post.platform === "INSTAGRAM" ? (
        <InstagramScreen post={post} />
      ) : (
        <LinkedInScreen post={post} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

/** A grey placeholder bar: the "still loading" parts of the page. */
function Sk({ className }: { className?: string }) {
  return <span aria-hidden className={cn("block rounded-md bg-[#e6e6e6] motion-safe:animate-pulse", className)} />;
}

function CueLogo({ className }: { className?: string }) {
  // Plain <img>: a fixed light wordmark, whatever Cue's own theme is.
  // eslint-disable-next-line @next/next/no-img-element
  return <img src="/brand/cue-logo-horizontal.png" alt="Cue" className={cn("w-auto select-none", className)} />;
}

function CueMark({ className }: { className?: string }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src="/brand/cue_icon.png" alt="Cue" className={cn("select-none", className)} />;
}

/** "Northwind Gym" -> "NG", "Acme" -> "AC". */
function initialsOf(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : name.trim().slice(0, 2)).toUpperCase();
}

function Initials({ name, color, className }: { name: string; color: string | null; className?: string }) {
  return (
    <span
      className={cn("grid shrink-0 place-items-center rounded-full font-semibold text-white", className)}
      style={{ backgroundColor: color ?? "#6d5dfc" }}
    >
      {initialsOf(name)}
    </span>
  );
}

/** Long copy folds behind "more", like the feeds do. */
function Folded({ text, limit, more, className }: { text: string; limit: number; more: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const body = text.trim();
  const long = body.length > limit;
  return (
    <span className={cn("wrap-break-word whitespace-pre-wrap", className)}>
      {open || !long ? body : `${body.slice(0, limit).trimEnd()}…`}
      {long && (
        <>
          {" "}
          <button type="button" onClick={() => setOpen((v) => !v)} className="font-semibold text-[#606060] hover:underline">
            {open ? "Show less" : more}
          </button>
        </>
      )}
    </span>
  );
}

function Carousel({ images, className }: { images: string[]; className?: string }) {
  const [i, setI] = useState(0);
  const n = images.length;
  const go = (d: number) => setI((v) => (v + d + n) % n);
  return (
    <div className={cn("relative bg-black", className)}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={images[i]} alt="" className="size-full object-cover" />
      {n > 1 && (
        <>
          <button type="button" aria-label="Previous image" onClick={() => go(-1)} className="absolute top-1/2 left-2 grid size-7 -translate-y-1/2 place-items-center rounded-full bg-white/85 text-[#262626] shadow">
            <ChevronLeft className="size-4" />
          </button>
          <button type="button" aria-label="Next image" onClick={() => go(1)} className="absolute top-1/2 right-2 grid size-7 -translate-y-1/2 place-items-center rounded-full bg-white/85 text-[#262626] shadow">
            <ChevronRight className="size-4" />
          </button>
          <span className="absolute top-2 right-2 rounded-full bg-black/60 px-2 py-0.5 text-xs font-medium text-white">
            {i + 1}/{n}
          </span>
        </>
      )}
    </div>
  );
}

/**
 * The screen the mock sits in: edge to edge on a phone, a rounded panel on a
 * tablet, and a browser window (with its title bar) on a computer.
 */
function Screen({ children, bg }: { children: React.ReactNode; bg: string }) {
  return (
    <div
      className="overflow-hidden border-y border-black/10 sm:rounded-2xl sm:border lg:shadow-xl lg:shadow-black/5"
      style={{ colorScheme: "light" }}
    >
      <div className="hidden items-center gap-3 border-b border-black/5 bg-[#f1f1f3] px-4 py-2.5 lg:flex">
        <span className="flex gap-1.5" aria-hidden>
          <span className="size-2.5 rounded-full bg-[#ff5f57]" />
          <span className="size-2.5 rounded-full bg-[#febc2e]" />
          <span className="size-2.5 rounded-full bg-[#28c840]" />
        </span>
        <span className="mx-auto flex h-6 w-full max-w-sm items-center justify-center rounded-md bg-white px-3">
          <Sk className="h-2 w-40 bg-[#ececec]" />
        </span>
        <span className="w-10" aria-hidden />
      </div>
      <div className="text-[#0f0f0f]" style={{ backgroundColor: bg }}>
        {children}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// YouTube: watch page (app on a phone, site on a tablet or computer)
// ---------------------------------------------------------------------------

function YouTubeScreen({ post }: { post: MockPost }) {
  return (
    <Screen bg="#ffffff">
      <div className="flex h-14 items-center gap-3 bg-white px-3 sm:px-4">
        <Menu className="hidden size-5 shrink-0 sm:block" aria-hidden />
        <CueLogo className="-ml-2 h-9 sm:h-10" />
        <div className="mx-auto hidden h-10 w-full max-w-xl items-center rounded-full border border-[#d3d3d3] pl-4 sm:flex">
          <Sk className="h-2.5 w-32" />
          <span className="ml-auto grid h-full w-16 place-items-center rounded-r-full border-l border-[#d3d3d3] bg-[#f8f8f8]">
            <Search className="size-4" aria-hidden />
          </span>
        </div>
        <div className="ml-auto flex items-center gap-4 sm:ml-0 sm:gap-3" aria-hidden>
          <Sk className="hidden size-8 rounded-full sm:block" />
          <Bell className="size-5" />
          <Search className="size-5 sm:hidden" />
          <Sk className="size-7 rounded-full sm:size-8" />
        </div>
      </div>

      <div className="grid gap-6 pb-8 sm:px-4 sm:pt-2 lg:grid-cols-[minmax(0,1fr)_340px] lg:px-6">
        <div className="min-w-0">
          {post.videoUrl ? (
            <video
              src={post.videoUrl}
              poster={post.coverUrl}
              controls
              playsInline
              preload="metadata"
              className="aspect-video w-full bg-black object-contain sm:rounded-xl"
            />
          ) : (
            <div className="grid aspect-video w-full place-items-center bg-[#0f0f0f] text-sm text-white/70 sm:rounded-xl">
              No video attached yet
            </div>
          )}

          <div className="px-3 sm:px-0">
            <h3 className="mt-3 text-lg leading-6 font-bold sm:text-xl sm:leading-7">{post.title?.trim() || "Untitled video"}</h3>
            {/* The app puts the view count under the title and folds the description away. */}
            <p className="mt-1 text-xs text-[#606060] sm:hidden">No views · Not published yet</p>

            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Initials name={post.name} color={post.color} className="size-9 text-xs sm:size-10 sm:text-sm" />
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold sm:text-base">{post.name}</div>
                <Sk className="mt-1 h-2 w-24" />
              </div>
              <span className="ml-auto rounded-full bg-[#0f0f0f] px-4 py-2 text-sm font-medium text-white sm:ml-0">Subscribe</span>
              <div className="flex w-full gap-2 overflow-hidden sm:ml-auto sm:w-auto">
                <Sk className="h-9 w-28 shrink-0 rounded-full" />
                <Sk className="h-9 w-20 shrink-0 rounded-full" />
                <Sk className="h-9 w-24 shrink-0 rounded-full sm:hidden lg:block lg:w-9" />
              </div>
            </div>

            <div className="mt-3 rounded-xl bg-[#f2f2f2] p-3 text-sm leading-5">
              <div className="hidden font-semibold sm:block">No views · Not published yet</div>
              {post.body.trim() ? (
                <Folded text={post.body} limit={180} more="...more" className="block sm:mt-1" />
              ) : (
                <Sk className="mt-2 h-2.5 w-2/3" />
              )}
            </div>

            <div className="mt-6 flex items-center gap-8">
              <span className="text-base font-bold sm:text-xl">Comments</span>
              <Sk className="h-3 w-20" />
            </div>
            <div className="mt-4 space-y-6 sm:mt-5">
              {post.firstComment && (
                <div className="flex gap-3">
                  <Initials name={post.name} color={post.color} className="size-8 text-xs sm:size-10 sm:text-sm" />
                  <div className="min-w-0 text-sm">
                    <div className="flex items-center gap-1 text-xs text-[#606060]">
                      <Pin className="size-3" aria-hidden /> Pinned by {post.name}
                    </div>
                    <div className="mt-0.5 flex items-center gap-2">
                      <span className="rounded-full bg-[#888] px-1.5 text-xs font-medium text-white">{post.name}</span>
                      <span className="text-xs text-[#606060]">just now</span>
                    </div>
                    <p className="mt-1 whitespace-pre-wrap">{post.firstComment}</p>
                  </div>
                </div>
              )}
              {[0, 1, 2].map((i) => (
                <div key={i} className={cn("flex gap-3", i === 2 && "hidden sm:flex")}>
                  <Sk className="size-8 shrink-0 rounded-full sm:size-10" />
                  <div className="flex-1 space-y-2 pt-1">
                    <Sk className="h-2.5 w-32" />
                    <Sk className={cn("h-2.5", i === 1 ? "w-1/2" : "w-4/5")} />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Up next: under the video on a phone or tablet, beside it on a computer. */}
        <aside className="grid gap-4 px-3 sm:grid-cols-2 sm:px-0 lg:block lg:space-y-3" aria-hidden>
          <div className="hidden gap-2 lg:flex">
            <Sk className="h-8 w-12 rounded-lg" />
            <Sk className="h-8 w-24 rounded-lg" />
            <Sk className="h-8 w-20 rounded-lg" />
          </div>
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className={cn("flex-col gap-2 lg:flex-row", i >= 2 ? "hidden sm:flex" : "flex", i >= 4 && "sm:hidden lg:flex")}>
              <Sk className="aspect-video w-full shrink-0 rounded-lg lg:w-[168px]" />
              <div className="flex flex-1 gap-3 lg:pt-1">
                <Sk className="size-9 shrink-0 rounded-full lg:hidden" />
                <div className="flex-1 space-y-2">
                  <Sk className="h-2.5 w-full" />
                  <Sk className="h-2.5 w-3/4" />
                  <Sk className="h-2 w-1/2" />
                </div>
              </div>
            </div>
          ))}
        </aside>
      </div>
    </Screen>
  );
}

// ---------------------------------------------------------------------------
// Instagram: home feed (app on a phone, icon rail on a tablet, full site on a computer)
// ---------------------------------------------------------------------------

function InstagramScreen({ post }: { post: MockPost }) {
  const username = post.handle.replace(/^@/, "") || post.name.toLowerCase().replace(/\s+/g, "_");
  const navLabel = "hidden xl:block";
  return (
    <Screen bg="#ffffff">
      <div className="flex text-[#0c1014]">
        <nav className="hidden w-[72px] shrink-0 flex-col gap-1 border-r border-[#dbdbdb] px-3 pt-6 pb-4 sm:flex xl:w-[220px]">
          <div className="mb-6 flex h-10 items-center px-1.5">
            <CueMark className="size-7 xl:hidden" />
            <CueLogo className="-ml-2 hidden h-10 xl:block" />
          </div>
          <span className="flex items-center gap-4 rounded-lg p-3 text-sm font-bold">
            <Home className="size-6 shrink-0" aria-hidden />
            <span className={navLabel}>Home</span>
          </span>
          <span className="flex items-center gap-4 rounded-lg p-3 text-sm">
            <Search className="size-6 shrink-0" aria-hidden />
            <span className={navLabel}>Search</span>
          </span>
          {Array.from({ length: 5 }, (_, i) => (
            <span key={i} className="flex items-center gap-4 p-3" aria-hidden>
              <Sk className="size-6 shrink-0 rounded-md" />
              <Sk className={cn("h-2.5 w-20", navLabel)} />
            </span>
          ))}
          <span className="flex items-center gap-4 p-3 text-sm">
            <Initials name={post.name} color={post.color} className="size-6 text-[9px]" />
            <span className={navLabel}>Profile</span>
          </span>
        </nav>

        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between px-3 py-2 sm:hidden">
            <CueLogo className="-ml-2 h-10" />
            <span className="flex items-center gap-5" aria-hidden>
              <Heart className="size-6" />
              <MessageCircle className="size-6" />
            </span>
          </div>

          <div className="mx-auto flex max-w-[860px] justify-center gap-14 sm:py-6">
            <div className="w-full min-w-0 sm:max-w-[470px]">
              <div className="flex gap-3 overflow-hidden px-3 pt-1 pb-3 sm:gap-4 sm:px-0 sm:pb-6" aria-hidden>
                {Array.from({ length: 7 }, (_, i) => (
                  <div key={i} className="flex shrink-0 flex-col items-center gap-1.5">
                    <Sk className="size-16 rounded-full" />
                    <Sk className="h-2 w-12" />
                  </div>
                ))}
              </div>

              <article className="border-t border-[#efefef] sm:border-t-0 sm:border-b sm:pb-4">
                <div className="flex items-center gap-2.5 px-3 py-2.5 sm:px-0">
                  <span className="rounded-full bg-linear-to-tr from-[#feda75] via-[#d62976] to-[#4f5bd5] p-[2px]">
                    <span className="block rounded-full bg-white p-[2px]">
                      <Initials name={post.name} color={post.color} className="size-8 text-xs" />
                    </span>
                  </span>
                  <span className="text-sm font-semibold">{username}</span>
                  <span className="text-sm text-[#737373]">· Just now</span>
                  <MoreHorizontal className="ml-auto size-5" aria-hidden />
                </div>
                {post.images.length > 0 ? (
                  <Carousel images={post.images} className="aspect-square w-full sm:rounded-md sm:border sm:border-[#dbdbdb]" />
                ) : post.videoUrl ? (
                  <video src={post.videoUrl} poster={post.coverUrl} controls playsInline preload="metadata" className="aspect-[4/5] w-full bg-black object-cover sm:rounded-md" />
                ) : (
                  <div className="grid aspect-square w-full place-items-center bg-[#fafafa] text-xs text-[#737373]">No image or video attached yet</div>
                )}
                <div className="flex items-center gap-4 px-3 pt-3 sm:px-0" aria-hidden>
                  <Heart className="size-6" />
                  <MessageCircle className="size-6" />
                  <Send className="size-6" />
                  <Bookmark className="ml-auto size-6" />
                </div>
                <div className="space-y-1.5 px-3 pt-2 pb-4 text-sm leading-5 sm:px-0 sm:pb-0">
                  <Sk className="h-2.5 w-24" />
                  {post.body.trim() && (
                    <p>
                      <span className="font-semibold">{username} </span>
                      <Folded text={post.body} limit={125} more="more" />
                    </p>
                  )}
                  {post.firstComment && (
                    <>
                      <p className="text-[#737373]">View 1 comment</p>
                      <p>
                        <span className="font-semibold">{username} </span>
                        <span className="whitespace-pre-wrap">{post.firstComment}</span>
                      </p>
                    </>
                  )}
                  <Sk className="hidden h-2.5 w-32 sm:block" />
                </div>
              </article>

              <div className="border-t border-[#efefef] sm:mt-4 sm:border-t-0" aria-hidden>
                <div className="flex items-center gap-2.5 px-3 py-2.5 sm:px-0">
                  <Sk className="size-8 rounded-full" />
                  <Sk className="h-2.5 w-28" />
                </div>
                <Sk className="h-28 w-full rounded-none sm:h-40 sm:rounded-md" />
              </div>
            </div>

            <aside className="hidden w-[300px] shrink-0 space-y-5 pt-4 xl:block" aria-hidden>
              <div className="flex items-center gap-3">
                <Sk className="size-11 rounded-full" />
                <div className="flex-1 space-y-1.5">
                  <Sk className="h-2.5 w-28" />
                  <Sk className="h-2 w-20" />
                </div>
              </div>
              <Sk className="h-2.5 w-32" />
              {Array.from({ length: 5 }, (_, i) => (
                <div key={i} className="flex items-center gap-3">
                  <Sk className="size-9 rounded-full" />
                  <div className="flex-1 space-y-1.5">
                    <Sk className="h-2.5 w-24" />
                    <Sk className="h-2 w-32" />
                  </div>
                  <Sk className="h-2.5 w-10" />
                </div>
              ))}
            </aside>
          </div>

          <div className="flex items-center justify-around border-t border-[#efefef] bg-white px-4 py-3 sm:hidden" aria-hidden>
            <Home className="size-6" />
            <Search className="size-6" />
            <Sk className="size-6 rounded-md" />
            <Sk className="size-6 rounded-md" />
            <Initials name={post.name} color={post.color} className="size-6 text-[9px]" />
          </div>
        </div>
      </div>
    </Screen>
  );
}

// ---------------------------------------------------------------------------
// LinkedIn: home feed (app on a phone, two columns on a tablet, three on a computer)
// ---------------------------------------------------------------------------

function LinkedInMedia({ post }: { post: MockPost }) {
  if (post.poll) {
    return (
      <div className="space-y-2 px-4 pb-3">
        <div className="text-sm font-semibold">{post.poll.question}</div>
        {post.poll.options.map((o, i) => (
          <div key={i} className="rounded-full border border-[#0a66c2] py-1.5 text-center text-sm font-semibold text-[#0a66c2]">
            {o}
          </div>
        ))}
        {post.poll.duration && <div className="text-xs text-[#666]">Runs for {POLL_RUNS[post.poll.duration]}</div>}
      </div>
    );
  }
  if (post.link) {
    let domain = post.link.url;
    try {
      domain = new URL(post.link.url).hostname.replace(/^www\./, "");
    } catch {}
    return (
      <div className="border-y border-[#e8e8e8]">
        {post.coverUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={post.coverUrl} alt="" className="aspect-[1.91/1] w-full object-cover" />
        ) : (
          <div className="grid aspect-[1.91/1] w-full place-items-center bg-[#eef3f8] text-[#56687a]">
            <Link2 className="size-8" aria-hidden />
          </div>
        )}
        <div className="bg-[#eef3f8] px-4 py-2.5">
          <div className="truncate text-sm font-semibold">{post.link.title || domain}</div>
          <div className="text-xs text-[#666]">{domain}</div>
        </div>
      </div>
    );
  }
  if (post.documentTitle) {
    return post.documentUrl && /\.pdf(\?|$)/i.test(post.documentUrl) ? (
      <iframe src={`${post.documentUrl}#toolbar=0&navpanes=0&view=FitH`} title={post.documentTitle} className="h-96 w-full border-y border-[#e8e8e8]" />
    ) : (
      <div className="flex items-center gap-3 border-y border-[#e8e8e8] bg-[#f3f6f8] px-4 py-6">
        <FileText className="size-8 text-[#0a66c2]" aria-hidden />
        <span className="truncate text-sm font-medium">{post.documentTitle}</span>
      </div>
    );
  }
  if (post.images.length > 0) return <Carousel images={post.images} className="aspect-[1.25/1] w-full" />;
  if (post.videoUrl) {
    return <video src={post.videoUrl} poster={post.coverUrl} controls playsInline preload="metadata" className="max-h-[520px] w-full bg-black" />;
  }
  return null;
}

function LinkedInScreen({ post }: { post: MockPost }) {
  // Full-bleed cards in the app; rounded, bordered cards on the site.
  const card = "border-y border-[#e0dfdc] bg-white sm:rounded-lg sm:border";
  return (
    <Screen bg="#f4f2ee">
      <div className="border-b border-[#e0dfdc] bg-white">
        <div className="mx-auto flex h-13 max-w-[1128px] items-center gap-3 px-3 sm:px-4">
          <CueMark className="size-8 shrink-0 rounded-md sm:size-9" />
          <div className="flex h-9 flex-1 items-center gap-2 rounded-md bg-[#edf3f8] px-3 sm:w-64 sm:flex-none">
            <Search className="size-4 text-[#666]" aria-hidden />
            <Sk className="h-2 w-24 bg-[#dde5ec]" />
          </div>
          <MessageCircle className="size-6 text-[#666] sm:hidden" aria-hidden />
          <div className="ml-auto hidden items-center gap-6 sm:flex" aria-hidden>
            {Array.from({ length: 5 }, (_, i) => (
              <div key={i} className={cn("flex-col items-center gap-1", i > 2 ? "hidden md:flex" : "flex")}>
                <Sk className="size-5 rounded" />
                <Sk className="h-1.5 w-10" />
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="mx-auto grid max-w-[1128px] gap-2 py-2 sm:gap-6 sm:px-4 sm:py-6 md:grid-cols-[225px_minmax(0,1fr)] lg:grid-cols-[225px_minmax(0,1fr)_300px]">
        <aside className="hidden md:block" aria-hidden>
          <div className={cn(card, "overflow-hidden")}>
            <Sk className="h-14 w-full rounded-none" />
            <div className="-mt-8 flex flex-col items-center gap-2 px-4 pb-4">
              <Sk className="size-16 rounded-full border-2 border-white" />
              <Sk className="h-3 w-28" />
              <Sk className="h-2 w-36" />
            </div>
            <div className="space-y-2 border-t border-[#e8e8e8] p-4">
              <Sk className="h-2 w-full" />
              <Sk className="h-2 w-2/3" />
            </div>
          </div>
        </aside>

        <div className="min-w-0 space-y-2 sm:space-y-3">
          <div className={cn(card, "hidden items-center gap-3 p-4 sm:flex")} aria-hidden>
            <Sk className="size-12 shrink-0 rounded-full" />
            <Sk className="h-11 flex-1 rounded-full" />
          </div>

          <article className={cn(card, "overflow-hidden text-[rgba(0,0,0,0.9)]")}>
            <div className="flex items-start gap-2 px-4 pt-3 pb-2">
              <Initials name={post.name} color={post.color} className="size-12 rounded-md text-sm" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold">{post.name}</div>
                <Sk className="mt-1 h-2 w-24" />
                <div className="mt-1 flex items-center gap-1 text-xs text-[#666]">
                  Now · <Globe className="size-3" aria-hidden />
                </div>
              </div>
              <MoreHorizontal className="size-5 text-[#666]" aria-hidden />
            </div>
            {post.body.trim() && (
              <p className="px-4 pb-3 text-sm leading-5">
                <Folded text={post.body} limit={210} more="...more" />
              </p>
            )}
            <LinkedInMedia post={post} />
            <div className="flex items-center justify-between px-4 py-2" aria-hidden>
              <Sk className="h-2 w-16" />
              <Sk className="h-2 w-20" />
            </div>
            <div className="mx-4 flex justify-around border-t border-[#e8e8e8] py-1 text-sm font-semibold text-[#666]" aria-hidden>
              {[
                [ThumbsUp, "Like"],
                [MessageCircle, "Comment"],
                [Repeat2, "Repost"],
                [Send, "Send"],
              ].map(([Icon, label]) => {
                const I = Icon as typeof ThumbsUp;
                return (
                  <span key={label as string} className="flex flex-col items-center gap-1 rounded px-2 py-2 text-xs sm:flex-row sm:gap-1.5 sm:py-2.5 sm:text-sm">
                    <I className="size-5" />
                    {label as string}
                  </span>
                );
              })}
            </div>
            {post.firstComment && (
              <div className="flex gap-2 px-4 pt-1 pb-4">
                <Initials name={post.name} color={post.color} className="size-8 rounded-md text-[10px]" />
                <div className="min-w-0 flex-1 rounded-lg rounded-tl-none bg-[#f2f2f2] px-3 py-2 text-sm">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold">{post.name}</span>
                    <span className="rounded bg-[#56687a] px-1 text-[10px] font-semibold text-white">Author</span>
                  </div>
                  <p className="mt-1 whitespace-pre-wrap">{post.firstComment}</p>
                </div>
              </div>
            )}
          </article>

          <div className={cn(card, "space-y-3 p-4")} aria-hidden>
            <div className="flex items-center gap-2">
              <Sk className="size-12 rounded-full" />
              <div className="flex-1 space-y-2">
                <Sk className="h-2.5 w-40" />
                <Sk className="h-2 w-24" />
              </div>
            </div>
            <Sk className="h-2.5 w-full" />
            <Sk className="h-2.5 w-4/5" />
            <Sk className="h-48 w-full" />
          </div>
        </div>

        <aside className="hidden lg:block" aria-hidden>
          <div className={cn(card, "space-y-4 p-4")}>
            <Sk className="h-3 w-32" />
            {Array.from({ length: 5 }, (_, i) => (
              <div key={i} className="space-y-1.5">
                <Sk className="h-2.5 w-full" />
                <Sk className="h-2 w-1/2" />
              </div>
            ))}
          </div>
        </aside>
      </div>

      <div className="flex items-center justify-around border-t border-[#e0dfdc] bg-white px-2 pt-2 pb-3 sm:hidden" aria-hidden>
        <span className="flex flex-col items-center gap-1 text-[10px] font-semibold text-[#191919]">
          <Home className="size-6" /> Home
        </span>
        {Array.from({ length: 4 }, (_, i) => (
          <span key={i} className="flex flex-col items-center gap-1">
            <Sk className="size-6 rounded" />
            <Sk className="h-1.5 w-9" />
          </span>
        ))}
      </div>
    </Screen>
  );
}
