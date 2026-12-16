import { publishingOptions, instagramUserTagSchema } from "@/lib/publishing-options";
import { format } from "date-fns";
import { getClients, getPost } from "@/lib/data";
import { requireUser } from "@/lib/auth";
import { getScopeClientId } from "@/lib/client-scope";
import { getTimeZone } from "@/lib/timezone-server";
import { zoned } from "@/lib/timezone";
import { Composer, type ComposerInitial } from "@/components/composer";
import { PageHeader } from "@/components/page-header";

export const dynamic = "force-dynamic";

export default async function ComposerPage({
  searchParams,
}: {
  searchParams: Promise<{ edit?: string; date?: string; time?: string; client?: string }>;
}) {
  const { edit, date, time, client } = await searchParams;
  const [clients, scopeClientId, timeZone] = await Promise.all([
    getClients(),
    getScopeClientId(),
    getTimeZone(),
  ]);
  const plain = clients.map((c) => ({
    id: c.id,
    name: c.name,
    color: c.color,
    accounts: c.accounts.map((a) => ({
      id: a.id,
      platform: a.platform,
      externalId: a.externalId,
      displayName: a.displayName,
    })),
  }));

  let initial: ComposerInitial | undefined;
  if (edit) {
    const post = await getPost(edit);
    // Only drafts/scheduled posts are editable; ignore anything else.
    if (post && (post.status === "DRAFT" || post.status === "SCHEDULED")) {
      initial = {
        id: post.id,
        clientId: post.clientId,
        body: post.body,
        firstComment: post.firstComment ?? "",
        createdVia: post.createdVia,
        requiresApproval: post.requiresApproval,
        youtubeRuleExempt: (await requireUser()).youtubeRuleExempt,
        title: post.title ?? "",
        youtubePrivacy:
          (post.youtubePrivacy as ComposerInitial["youtubePrivacy"]) ?? null,
        youtubeTags: post.youtubeTags,
        youtubeCategoryId: post.youtubeCategoryId,
        publishOptions: publishingOptions(post.publishOptions),
        accountIds: post.targets.map((t) => t.accountId),
        // The picker shows wall-clock time, so format in the viewer's zone:
        // in the server's (UTC) zone, saving an untouched edit would shift
        // the post by the viewer's UTC offset.
        scheduledAt: post.scheduledAt
          ? format(post.scheduledAt, "yyyy-MM-dd'T'HH:mm", {
              in: zoned(timeZone),
            })
          : "",
        media: post.media.map((m) => ({
          type: m.type,
          url: m.url,
          storageKey: m.storageKey,
          title: m.title ?? undefined,
          role: m.role === "COVER" ? "COVER" : "CONTENT",
          altText: m.altText ?? undefined,
          userTags: m.userTags ? instagramUserTagSchema.array().parse(m.userTags) : undefined,
          sizeBytes: m.sizeBytes ?? undefined,
        })),
        overrides: Object.fromEntries(
          post.targets
            .filter((t) => t.bodyOverride)
            .map((t) => [t.accountId, t.bodyOverride as string]),
        ),
        link: (post.link as ComposerInitial["link"]) ?? null,
        poll: (post.poll as ComposerInitial["poll"]) ?? null,
      };
    }
  }

  // A slot picked on the calendar prefills the schedule field: its date, and
  // its time when the slot had one (week view), else 09:00 local.
  const slotTime = time && /^([01]\d|2[0-3]):[0-5]\d$/.test(time) ? time : "09:00";
  const prefillDate =
    date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T${slotTime}` : undefined;
  // A client picked in the topbar switcher fixes the post's client, so the
  // composer hides its own Client picker. An edit keeps its post's client:
  // when that differs from the switcher, the picker stays.
  const scopedClientId =
    scopeClientId && clients.some((c) => c.id === scopeClientId)
      ? scopeClientId
      : undefined;
  const lockedClientId = initial
    ? initial.clientId === scopedClientId
      ? scopedClientId
      : undefined
    : scopedClientId;
  // The calendar passes a client only when exactly one was filtered, so a new
  // post never silently inherits a filter. Ignore ids outside this workspace.
  const prefillClientId =
    lockedClientId ??
    (client && clients.some((c) => c.id === client) ? client : undefined);

  return (
    <div className="space-y-8">
      <PageHeader
        className="mx-auto max-w-6xl"
        eyebrow={
          initial ? (
            <>
              <span className="tally text-standby" />
              Editing a {edit && initial.scheduledAt ? "scheduled post" : "draft"}
            </>
          ) : (
            "Compose"
          )
        }
        title={
          initial ? (
            <>
              Fine-tune the <em>cue.</em>
            </>
          ) : (
            <>
              Write it once. <em>Cue it everywhere.</em>
            </>
          )
        }
        description={
          initial
            ? "Changes apply to every account this post targets."
            : lockedClientId
              ? "Pick the accounts, write the post, then choose when it goes out."
              : "Pick the client and accounts, write the post, then choose when it goes out."
        }
      />
      <Composer
        clients={plain}
        initial={initial}
        prefillDate={prefillDate}
        defaultClientId={prefillClientId}
        lockedClientId={lockedClientId}
      />
    </div>
  );
}
