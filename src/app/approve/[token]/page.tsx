import type { Metadata } from "next";
import { cookies } from "next/headers";
import { format } from "date-fns";
import { loadReview, trustCookieName } from "@/lib/approvals";
import { Logo } from "@/components/brand/logo";
import { CalendarClock, Info } from "lucide-react";
import { PlatformIcon, PLATFORM_META } from "@/components/post-bits";
import { PlatformMockups, type MockPost } from "@/components/approval-mockups";
import { ApprovalDecision } from "@/components/approval-review-panel";
import { Files, LinkCard, OtherTexts } from "@/components/post-review";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Review a post",
  // Approval links are private: keep them out of search engines and referrers.
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function ApprovePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const trust = (await cookies()).get(trustCookieName(token))?.value;
  const review = await loadReview(token, trust);

  if (review.state !== "open") {
    const title =
      review.state === "expired"
        ? "This approval link has expired."
        : review.state === "revoked"
          ? "This approval link was withdrawn."
          : "This approval link doesn't work.";
    return (
      <Frame>
        <div className="bg-card mx-auto mt-10 w-full max-w-2xl rounded-2xl border p-8 text-center">
          <h1 className="font-display text-2xl">{title}</h1>
          <p className="text-muted-foreground mt-3 text-sm leading-relaxed">
            Ask the person who sent it for a new link. Nothing is published without an approval.
          </p>
        </div>
      </Frame>
    );
  }

  const { post } = review;
  const content = post.media.filter((m) => m.role !== "COVER");
  const images = content.filter((m) => m.type === "IMAGE").map((m) => m.url);
  const video = content.find((m) => m.type === "VIDEO")?.url;
  const doc = content.find((m) => m.type === "DOCUMENT");
  const cover = post.media.find((m) => m.role === "COVER")?.url;
  // The previews show one video, or some of the pictures, or a document's first page.
  const showFiles = content.length > 1 || doc !== undefined;
  const mocks: MockPost[] = post.targets.map((t) => ({
    platform: t.platform,
    name: post.client.name,
    handle: t.handle,
    color: post.client.color,
    body: t.body,
    title: post.title ?? undefined,
    privacy: post.youtubePrivacy,
    images,
    videoUrl: video,
    coverUrl: cover,
    documentTitle: doc ? (doc.title ?? "Document") : undefined,
    documentUrl: doc?.url,
    link: post.link ?? undefined,
    poll: post.poll ?? undefined,
    firstComment: t.firstComment ?? undefined,
  }));

  const networks = [...new Set(post.targets.map((t) => PLATFORM_META[t.platform].label))];
  const lastNote = review.lastEvent?.decision === "CHANGES_REQUESTED" ? review.lastEvent.note : null;

  return (
    <main className="bg-background min-h-dvh pb-28 sm:pb-14">
      <ApprovalDecision
        token={token}
        hash={review.hash}
        email={review.email}
        verified={review.verified !== null}
        closed={review.closed}
        approval={post.approval}
        clientName={post.client.name}
        networks={networks.join(" and ")}
      />

      <div className="mx-auto flex max-w-6xl flex-col gap-6 px-5 pt-8 sm:pt-10">
        <header className="max-w-3xl space-y-3">
          <p className="label-caps text-standby-ink">Preview · not posted yet</p>
          <h1 className="font-display text-2xl leading-tight sm:text-3xl">
            {review.from} asked you to review a post for {post.client.name}.
          </h1>
          <ul className="flex flex-wrap gap-2 text-xs">
            <li className="bg-card inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1">
              <CalendarClock className="text-muted-foreground size-3.5" aria-hidden />
              {post.scheduledAt
                ? `Planned for ${format(post.scheduledAt, "EEE d MMM yyyy, h:mm a")} UTC`
                : "Not scheduled yet"}
            </li>
            {/* Several networks: the preview's tabs name them instead. */}
            {post.targets.length === 1 && post.targets.map((t, i) => (
              <li key={i} className="bg-card inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1">
                <PlatformIcon platform={t.platform} brand className="size-3.5" />
                {PLATFORM_META[t.platform].label}
                <span className="text-muted-foreground">
                  · {t.handle}
                  {t.platform === "YOUTUBE" ? ` · ${post.youtubePrivacy}` : ""}
                </span>
              </li>
            ))}
            {post.targets.length > 1 && post.targets.some((t) => t.platform === "YOUTUBE") && (
              <li className="bg-card inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1">
                <PlatformIcon platform="YOUTUBE" brand className="size-3.5" />
                YouTube
                <span className="text-muted-foreground">· {post.youtubePrivacy}</span>
              </li>
            )}
          </ul>
          {post.approval === "APPROVED" && post.approvedBy && (
            <Callout tone="good">
              Already approved by {post.approvedBy}. If you spot a problem, you can still ask for changes.
            </Callout>
          )}
          {post.approval === "CHANGES_REQUESTED" && lastNote && (
            <Callout tone="warn">Last change request: &ldquo;{lastNote}&rdquo;</Callout>
          )}
        </header>

        <div className="-mx-5 sm:mx-0">
          <PlatformMockups posts={mocks} />
        </div>

        {(showFiles || post.link || post.otherTexts.length > 0 || post.otherSettings.length > 0) && (
          <section aria-label="Also part of this post" className="max-w-3xl space-y-2.5 [overflow-wrap:anywhere]">
            {showFiles && <Files files={post.media} />}
            {post.link && <LinkCard link={post.link} />}
            <OtherTexts items={post.otherTexts} />
            {post.otherSettings.length > 0 && (
              <p className="text-muted-foreground text-sm">Also set: {post.otherSettings.join(" · ")}</p>
            )}
          </section>
        )}

        <footer className="text-muted-foreground max-w-3xl space-y-1.5 text-xs leading-relaxed">
          <p>
            This private link is for {review.email} and works until {format(review.expiresAt, "d MMMM")}.{" "}
            {review.verified
              ? "This browser is confirmed as theirs, so no code is needed."
              : "Opened from a copied link, so we'll email a code to confirm it's them."}{" "}
            Nothing is published until someone approves it.
          </p>
          <p>
            A preview made by Cue inside a page like the network&apos;s. The grey parts stand in for the rest of the site;
            only the post is real. Each network decides the final look.
          </p>
        </footer>
      </div>
    </main>
  );
}

function Callout({ tone, children }: { tone: "good" | "warn"; children: React.ReactNode }) {
  return (
    <p
      className={
        tone === "good"
          ? "bg-live/10 text-live-ink flex items-start gap-2 rounded-xl px-3 py-2 text-sm"
          : "bg-standby/10 text-standby-ink flex items-start gap-2 rounded-xl px-3 py-2 text-sm"
      }
    >
      <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span>{children}</span>
    </p>
  );
}

function CueHomeLogo() {
  return (
    <div className="w-full [&_img]:max-w-28">
      <Logo />
    </div>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <main className="bg-background min-h-dvh">
      <div className="mx-auto flex max-w-6xl flex-col gap-8 px-5 py-10">
        <CueHomeLogo />
        {children}
      </div>
    </main>
  );
}
