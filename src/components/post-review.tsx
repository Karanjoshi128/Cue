"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { BarChart3, Captions, FileText, Languages, Link2, MessageSquare, Pencil, Play, type LucideIcon } from "lucide-react";
import type { PostReview } from "@/lib/approvals";
import { PLATFORM_META } from "@/components/post-bits";

// What a person has to see before they approve a post. Shared by the Queue's
// cards, "Approve all" and the approval link's page.

export const POLL_RUNS: Record<string, string> = {
  ONE_DAY: "1 day",
  THREE_DAYS: "3 days",
  SEVEN_DAYS: "1 week",
  FOURTEEN_DAYS: "2 weeks",
};

/** Text cut to a few lines, with a button that shows the rest. */
export function Caption({ body, lines = 2 }: { body: string; lines?: 2 | 4 }) {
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

  const clamp = lines === 4 ? "line-clamp-4" : "line-clamp-2";
  return (
    <div>
      <p ref={text} className={expanded ? "whitespace-pre-wrap" : `${clamp} whitespace-pre-wrap`}>{body}</p>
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

/** Translations and captions, in full. */
export function OtherTexts({ items }: { items: PostReview["otherTexts"] }) {
  return items.map(({ label, text }, i) => (
    <Extra key={i} icon={label.startsWith("In ") ? Languages : Captions} label={label}>
      <Caption body={text} />
    </Extra>
  ));
}

/** The whole address, title and description of a link card. */
export function LinkCard({ link }: { link: NonNullable<PostReview["link"]> }) {
  return (
    <Extra icon={Link2} label="Link card">
      <Caption body={[link.url, link.title, link.description].filter(Boolean).join("\n")} />
    </Extra>
  );
}

/** The link card, poll, document, first comment, translations and captions, when the post has them. */
export function ReviewExtras({ post }: { post: PostReview }) {
  return (
    <>
      {post.link && <LinkCard link={post.link} />}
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
      <OtherTexts items={post.otherTexts} />
    </>
  );
}

/**
 * Each file, opening in a new tab. A video loads only when someone plays it, so
 * a long queue stays quick. Several files are numbered, for the settings that
 * belong to one of them.
 */
export function Files({ files }: { files: PostReview["files"] }) {
  if (!files.length) return null;
  const content = files.filter((file) => file.role !== "COVER");
  const tiles = files.map((file) => ({
    ...file,
    number: content.length > 1 && file.role !== "COVER" ? content.indexOf(file) + 1 : null,
  }));
  return (
    <ul className="flex flex-wrap gap-2" aria-label="Files in this post">
      {tiles.map(({ type, url, role, number }, i) => (
        <li key={i}>
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            aria-label={
              role === "COVER"
                ? "Open the thumbnail"
                : `${type === "VIDEO" ? "Play" : "Open"} the ${type.toLowerCase()}${number ? `, file ${number}` : ""}`
            }
            className="bg-muted text-muted-foreground hover:text-foreground focus-visible:ring-ring/30 relative grid h-16 w-20 place-items-center overflow-hidden rounded-lg border text-[0.6875rem] font-medium transition-colors outline-none focus-visible:ring-3"
          >
            {number && (
              <span className="bg-background/90 text-foreground absolute top-1 left-1 grid h-4 min-w-4 place-items-center rounded px-1 text-[0.625rem] leading-none font-semibold" aria-hidden>
                {number}
              </span>
            )}
            {type === "IMAGE" ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img className="size-full object-cover" src={url} alt="" loading="lazy" />
            ) : (
              <span className="grid justify-items-center gap-1">
                {type === "VIDEO" ? <Play className="size-4" aria-hidden /> : <FileText className="size-4" aria-hidden />}
                {type === "VIDEO" ? "Play video" : "Open file"}
              </span>
            )}
          </a>
        </li>
      ))}
    </ul>
  );
}

/** On a Queue card that waits for a decision: the whole post, not only its text. */
export function ReviewDetails({ review }: { review: PostReview }) {
  return (
    <div className="mt-3 space-y-2.5 [overflow-wrap:anywhere]">
      {review.title && <p className="text-[0.9375rem] font-semibold">{review.title}</p>}
      {review.body && (
        <div className="text-[0.9375rem] leading-relaxed">
          <Caption body={review.body} lines={4} />
        </div>
      )}
      <Files files={review.files} />
      <ReviewExtras post={review} />
      {review.accounts.map(
        ({ platform, displayName, bodyOverride }, i) =>
          bodyOverride && (
            <Extra key={i} icon={Pencil} label={`Own text for ${displayName} on ${PLATFORM_META[platform].label}`}>
              <Caption body={bodyOverride} />
            </Extra>
          ),
      )}
      {review.otherSettings.length > 0 && (
        <p className="text-muted-foreground text-xs">Also set: {review.otherSettings.join(" · ")}</p>
      )}
    </div>
  );
}
