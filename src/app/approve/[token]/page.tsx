import type { Metadata } from "next";
import { format } from "date-fns";
import { loadReview } from "@/lib/approvals";
import { Logo } from "@/components/brand/logo";
import { PLATFORM_META } from "@/components/post-bits";
import { PlatformMockups, type MockPost } from "@/components/approval-mockups";
import { ApprovalReviewPanel } from "@/components/approval-review-panel";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Review a post",
  // Approval links are private: keep them out of search engines and referrers.
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function ApprovePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const review = await loadReview(token);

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
  const mocks: MockPost[] = post.targets.map((t) => ({
    platform: t.platform,
    name: post.client.name,
    handle: t.handle,
    color: post.client.color,
    body: t.body,
    title: post.title ?? undefined,
    privacy: post.youtubePrivacy ?? undefined,
    images,
    videoUrl: video,
    coverUrl: cover,
    documentTitle: doc ? (doc.title ?? "Document") : undefined,
    documentUrl: doc?.url,
    link: post.link ?? undefined,
    poll: post.poll ? { question: post.poll.question, options: post.poll.options } : undefined,
    firstComment: post.firstComment ?? undefined,
  }));

  return (
    <Frame logo={false}>
      {/* The decision sits top right, beside the request; on a phone, under it. */}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_400px] lg:items-start lg:gap-10">
        <div className="space-y-8">
          <CueHomeLogo />
          <header className="w-full max-w-2xl space-y-2">
            <p className="label-caps text-standby-ink">Preview · not posted yet</p>
            <h1 className="font-display text-3xl leading-tight">
              {review.from} asked you to review a post for {post.client.name}.
            </h1>
            <p className="text-muted-foreground text-sm">
              {post.scheduledAt
                ? `Planned for ${format(post.scheduledAt, "EEEE d MMMM yyyy, h:mm a")} (UTC). `
                : "Not scheduled yet. "}
              {post.targets.length === 1
                ? `Goes to ${PLATFORM_META[post.targets[0].platform].label}.`
                : `Goes to ${post.targets.map((t) => PLATFORM_META[t.platform].label).join(", ")}.`}
            </p>
          </header>
        </div>
        <div className="w-full max-w-2xl lg:max-w-none">
          <ApprovalReviewPanel
            token={token}
            hash={review.hash}
            email={review.email}
            closed={review.closed}
            approval={post.approval}
            approvedBy={post.approvedBy}
            lastNote={review.lastEvent?.decision === "CHANGES_REQUESTED" ? review.lastEvent.note : null}
            expires={format(review.expiresAt, "d MMMM")}
          />
        </div>
      </div>

      <div className="-mx-5 space-y-3 sm:mx-0">
        <PlatformMockups posts={mocks} />
        <p className="text-muted-foreground px-5 text-xs leading-relaxed sm:px-0">
          A preview made by Cue, shown inside a page like the network&apos;s. The grey parts stand in for the rest of the
          site; only the post is real. Each network decides the final look.
        </p>
      </div>
    </Frame>
  );
}

function CueHomeLogo() {
  return (
    <div className="w-full [&_img]:max-w-28">
      <Logo />
    </div>
  );
}

function Frame({ children, logo = true }: { children: React.ReactNode; logo?: boolean }) {
  return (
    <main className="bg-background min-h-dvh">
      <div className="mx-auto flex max-w-6xl flex-col gap-8 px-5 py-10">
        {logo && <CueHomeLogo />}
        {children}
      </div>
    </main>
  );
}
