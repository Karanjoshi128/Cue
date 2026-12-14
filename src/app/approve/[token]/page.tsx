import type { Metadata } from "next";
import { format } from "date-fns";
import type { Platform } from "@prisma/client";
import { loadReview } from "@/lib/approvals";
import { Logo } from "@/components/brand/logo";
import { InstagramPreview, LinkedInPreview, YouTubePreview } from "@/components/post-preview";
import { PlatformIcon, PLATFORM_META } from "@/components/post-bits";
import { ApprovalReviewPanel } from "@/components/approval-review-panel";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Review a post",
  // Approval links are private: keep them out of search engines and referrers.
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

const PREVIEW: Record<Platform, typeof LinkedInPreview> = {
  LINKEDIN: LinkedInPreview,
  INSTAGRAM: InstagramPreview,
  YOUTUBE: YouTubePreview,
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
        <div className="bg-card rounded-2xl border p-8 text-center">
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

  return (
    <Frame>
      <header className="space-y-2">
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

      <div className="grid gap-6">
        {post.targets.map((t, i) => {
          const Preview = PREVIEW[t.platform];
          return (
            <section key={i} className="space-y-3">
              <h2 className="flex items-center gap-2 text-sm font-medium">
                <PlatformIcon platform={t.platform} brand className="size-4" />
                {PLATFORM_META[t.platform].label} · {t.handle}
                {t.platform === "YOUTUBE" && post.youtubePrivacy && (
                  <span className="text-muted-foreground font-normal">· {post.youtubePrivacy}</span>
                )}
              </h2>
              <div className="bg-canvas/60 rounded-2xl border p-3 sm:p-4">
                <Preview
                  name={post.client.name}
                  handle={t.handle}
                  color={post.client.color}
                  body={t.body}
                  title={post.title ?? undefined}
                  images={images}
                  videoUrl={video}
                  documentTitle={doc?.title ?? undefined}
                  documentUrl={doc?.url}
                  link={post.link ?? undefined}
                  poll={post.poll ?? undefined}
                />
              </div>
            </section>
          );
        })}
        {post.firstComment && (
          <section className="space-y-2">
            <h2 className="text-sm font-medium">First comment</h2>
            <p className="bg-card rounded-xl border p-3 text-sm whitespace-pre-wrap">{post.firstComment}</p>
          </section>
        )}
        <p className="text-muted-foreground text-xs leading-relaxed">
          A preview made by Cue. It approximates each network&apos;s layout; the platform decides the final look.
        </p>
      </div>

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
    </Frame>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <main className="bg-background min-h-dvh">
      <div className="mx-auto flex max-w-2xl flex-col gap-8 px-5 py-10">
        <div className="w-28 [&_img]:max-w-full">
          <Logo />
        </div>
        {children}
      </div>
    </main>
  );
}
