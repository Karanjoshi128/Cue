import Link from "next/link";
import { Download } from "lucide-react";
import type { Plan } from "@prisma/client";
import { listWorkspaces, WORKSPACE_SORTS, type WorkspaceSort } from "@/lib/admin-data";
import { PLAN_ORDER, PLANS } from "@/lib/plans";
import {
  AdminHeader,
  Ago,
  Empty,
  FilterTabs,
  Pager,
  Panel,
  Pill,
  qs,
  SearchForm,
  SortTh,
  Table,
  Td,
  Th,
  When,
} from "@/components/admin/admin-ui";

export const metadata = { title: "Workspaces" };

export default async function AdminWorkspacesPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; status?: string; plan?: string; sort?: string; page?: string; deleted?: string }>;
}) {
  const sp = await searchParams;
  const status = sp.status === "suspended" || sp.status === "active" || sp.status === "deleting" ? sp.status : undefined;
  const plan = (PLAN_ORDER as string[]).includes(sp.plan ?? "") ? (sp.plan as Plan) : undefined;
  const sort = (WORKSPACE_SORTS as readonly string[]).includes(sp.sort ?? "") ? (sp.sort as WorkspaceSort) : "newest";
  const data = await listWorkspaces({ q: sp.q, status, plan, sort, page: Number(sp.page) || 1 });
  // Every link keeps the other filters; changing one goes back to page 1.
  const link = (extra: Record<string, string | number | undefined>) =>
    qs("/admin/workspaces", { q: sp.q, status, plan, sort: sort === "newest" ? undefined : sort, ...extra });
  const sortLink = (key: WorkspaceSort) => link({ sort: key === "newest" ? undefined : key, page: undefined });
  const filtered = !!(sp.q || status || plan);

  return (
    <>
      <AdminHeader
        eyebrow="Tenants"
        title="Workspaces"
        description="Every workspace on Cue. Open one to change its plan and features, add a note, view it as its admin, or suspend it."
        actions={
          <a
            href={qs("/admin/export/workspaces", { q: sp.q, status, plan, sort })}
            className="bg-card hover:bg-accent inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-sm"
          >
            <Download className="size-3.5" aria-hidden /> Export CSV
          </a>
        }
      />
      {sp.deleted && (
        <p className="bg-card rounded-xl border px-4 py-3 text-sm" role="status">
          The workspace was deleted for good. The audit log has the details.
        </p>
      )}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <FilterTabs
            active={status ?? "all"}
            items={[
              { key: "all", label: "All", href: link({ status: undefined, page: undefined }), count: data.counts.all },
              { key: "active", label: "Active", href: link({ status: "active", page: undefined }), count: data.counts.active },
              { key: "suspended", label: "Suspended", href: link({ status: "suspended", page: undefined }), count: data.counts.suspended },
              // Only worth a tab while something is waiting to be deleted.
              ...(data.counts.deleting > 0 || status === "deleting"
                ? [{ key: "deleting", label: "Being deleted", href: link({ status: "deleting", page: undefined }), count: data.counts.deleting }]
                : []),
            ]}
          />
          <FilterTabs
            label="Plan"
            active={plan ?? "any"}
            items={[
              { key: "any", label: "Any plan", href: link({ plan: undefined, page: undefined }) },
              ...PLAN_ORDER.map((p) => ({ key: p, label: PLANS[p].label, href: link({ plan: p, page: undefined }) })),
            ]}
          />
        </div>
        <SearchForm placeholder="Search name, member email or ID" q={sp.q} hidden={{ status, plan, sort: sort === "newest" ? undefined : sort }} />
      </div>
      <Panel flush>
        {data.rows.length === 0 ? (
          <Empty clearHref={filtered ? "/admin/workspaces" : undefined}>
            {data.total > 0 ? "This page is past the end of the list." : filtered ? "No workspaces match these filters." : "No workspaces yet."}
          </Empty>
        ) : (
          <Table className="min-w-[900px]">
            <thead>
              <tr>
                <SortTh href={sortLink("name")} active={sort === "name"} dir="asc">Workspace</SortTh>
                <Th>Plan</Th>
                <SortTh href={sortLink("members")} active={sort === "members"} className="text-right">Members</SortTh>
                <SortTh href={sortLink("clients")} active={sort === "clients"} className="text-right">Clients</SortTh>
                <Th className="text-right">Posts this month</Th>
                <Th>Storage</Th>
                <Th>Last active</Th>
                <SortTh
                  href={sortLink(sort === "newest" ? "oldest" : "newest")}
                  active={sort === "newest" || sort === "oldest"}
                  dir={sort === "oldest" ? "asc" : "desc"}
                >
                  Created
                </SortTh>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((w) => (
                <tr key={w.id} className="hover:bg-muted/40">
                  <Td className="max-w-72">
                    <Link href={`/admin/workspaces/${w.id}`} className="block truncate font-medium underline-offset-4 hover:underline" title={w.name}>
                      {w.name}
                    </Link>
                    <div className="text-muted-foreground truncate text-xs">{w.owner ?? "No members"}</div>
                    {w.deleteAt ? (
                      <Pill tone="bad" className="mt-1.5">
                        Deletes <When date={w.deleteAt} pattern="d MMM" />
                      </Pill>
                    ) : (
                      w.suspended && <Pill tone="bad" className="mt-1.5">Suspended</Pill>
                    )}
                  </Td>
                  <Td>{PLANS[w.plan].label}</Td>
                  <Td className="text-right font-mono tabular-nums">{w.members}</Td>
                  <Td className="text-right font-mono tabular-nums">{w.clients}</Td>
                  <Td className="text-right font-mono tabular-nums">{w.postsThisMonth}</Td>
                  <Td>{w.storage ? `Own ${w.storage === "R2" ? "R2" : "S3"}` : <span className="text-muted-foreground">Cue&apos;s</span>}</Td>
                  <Td><Ago date={w.lastSeenAt} /></Td>
                  <Td><Ago date={w.createdAt} /></Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        <Pager page={data.page} total={data.total} href={(page) => link({ page })} />
      </Panel>
    </>
  );
}
