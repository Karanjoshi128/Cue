import { optInFeatureOn } from "@/lib/plans";
import { getWorkspace } from "@/lib/data";
import { loadQueue } from "@/lib/queue";
import { approvalActivity, reviewOf, waitingForApproval } from "@/lib/approvals";
import { getScopeClientId } from "@/lib/client-scope";
import { getCurrentUser, requireWorkspaceId } from "@/lib/auth";
import { POST_FILTERS, type PostFilter } from "@/lib/post-filters";
import { QueueList } from "@/components/queue-list";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { getTimeZone } from "@/lib/timezone-server";
import Link from "next/link";
import { Plus } from "lucide-react";

export const dynamic = "force-dynamic";

export default async function QueuePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { status, published, q } = await searchParams;
  const upper = String(status ?? "").toUpperCase();
  const initialFilter: PostFilter = POST_FILTERS.includes(upper as PostFilter)
    ? (upper as PostFilter)
    : "ALL";

  const [workspaceId, clientId] = await Promise.all([requireWorkspaceId(), getScopeClientId()]);
  const [queue, user, timeZone, workspace] = await Promise.all([
    loadQueue(workspaceId, { clientId, published: Number(published), search: String(q ?? "") }),
    getCurrentUser(),
    getTimeZone(),
    getWorkspace(),
  ]);
  const [activity, waiting] = await Promise.all([
    user ? approvalActivity(user.workspaceId, queue.posts.map((p) => p.id)) : { links: [], events: [] },
    workspace && optInFeatureOn(workspace, "bulk_approve")
      ? waitingForApproval(workspace.id, clientId)
      : null,
  ]);
  const links = Map.groupBy(activity.links, (l) => l.postId);
  const events = Map.groupBy(activity.events, (e) => e.postId);
  const plain = queue.posts.map((p) => ({
    id: p.id,
    body: p.body,
    status: p.status,
    approval: p.approval,
    createdVia: p.createdVia,
    // Everything the approver has to see, while the card offers Approve.
    review:
      p.approval !== "APPROVED" && (p.status === "DRAFT" || p.status === "SCHEDULED") ? reviewOf(p) : null,
    approvalLinks: (links.get(p.id) ?? []).map((l) => ({
      id: l.id,
      email: l.email,
      state: l.state,
      url: l.url,
      viewedAt: l.viewedAt?.toISOString() ?? null,
      expiresAt: l.expiresAt.toISOString(),
    })),
    lastDecision: (() => {
      const e = events.get(p.id)?.[0];
      return e
        ? { decision: e.decision, actor: e.actorName || e.actorEmail, via: e.via, verifiedBy: e.verifiedBy, note: e.note, at: e.createdAt.toISOString() }
        : null;
    })(),
    scheduledAt: p.scheduledAt?.toISOString() ?? null,
    clientName: p.client.name,
    clientColor: p.client.color,
    targets: p.targets.map((t) => ({
      id: t.id,
      platform: t.platform,
      status: t.status,
      error: t.error,
      permalink: t.permalink,
      enhancementError: t.enhancementError,
      thumbnailPending: t.platform === "YOUTUBE" && t.status === "PUBLISHED" && !t.enhancedAt && p.media.some((m) => m.role === "COVER"),
    })),
    comments: p.comments.map((c) => ({
      id: c.id,
      body: c.body,
      authorName: c.author.name ?? c.author.email,
      authorId: c.authorId,
      createdAt: c.createdAt.toISOString(),
    })),
  }));

  return (
    <div className="mx-auto max-w-5xl space-y-8">
      <PageHeader
        eyebrow={
          <>
            Queue
            <span className="text-border">/</span>
            {queue.counts.ALL} post{queue.counts.ALL === 1 ? "" : "s"}
            {queue.awaiting > 0 && (
              <>
                <span className="text-border">/</span>
                <span className="text-standby-ink">{queue.awaiting} in review</span>
              </>
            )}
          </>
        }
        title={
          <>
            Every post, <em>in order.</em>
          </>
        }
        description="What needs you comes first, then everything on standby, day by day. Approve, edit or retry anything here, and leave notes for your team."
        actions={
          <Button render={<Link href="/composer" />}>
            <Plus /> New post
          </Button>
        }
      />
      {/* Keyed so a ?status= change (e.g. from the command menu) resets the tab. */}
      <QueueList
        key={initialFilter}
        posts={plain}
        counts={queue.counts}
        published={queue.published}
        search={queue.search}
        moreMatches={queue.moreMatches}
        initialFilter={initialFilter}
        currentUserId={user?.id ?? ""}
        currentUserName={user?.name ?? user?.email ?? ""}
        timeZone={timeZone}
        waiting={waiting}
      />
    </div>
  );
}
