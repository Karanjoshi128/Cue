import { notFound } from "next/navigation";
import { getScopeClientId } from "@/lib/client-scope";
import { getCurrentUser } from "@/lib/auth";
import { workspaceFeatureAvailable } from "@/lib/plans";
import { DESK_FILTERS, type DeskFilter } from "@/lib/reply-desk/config";
import { getReplyDeskPage } from "@/lib/reply-desk/data";
import { ReplyDeskView } from "@/components/reply-desk-view";

export const dynamic = "force-dynamic";

export default async function RepliesPage({
  searchParams,
}: {
  searchParams: Promise<{ show?: string; connected?: string; sort?: string; limit?: string }>;
}) {
  // Hidden until Instagram and Google approve comment access (reply-desk/config.ts),
  // except in workspaces unlocked early.
  const user = await getCurrentUser();
  if (!user || !(await workspaceFeatureAvailable(user.workspaceId, "reply_desk"))) notFound();
  const [{ show, connected, sort, limit }, clientId] = await Promise.all([searchParams, getScopeClientId()]);
  const filter: DeskFilter = DESK_FILTERS.includes(show as DeskFilter) ? (show as DeskFilter) : "questions";
  const data = await getReplyDeskPage(filter, clientId, {
    oldestFirst: sort === "oldest",
    limit: Number(limit) || undefined,
  });
  return <ReplyDeskView data={data} filter={filter} justConnected={!!connected} />;
}
