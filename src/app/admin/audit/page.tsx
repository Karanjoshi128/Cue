import Link from "next/link";
import { Download } from "lucide-react";
import { listAudit } from "@/lib/admin-data";
import { AUDIT_GROUPS, describeAudit, type AuditGroup } from "@/lib/admin-audit";
import {
  AdminHeader,
  Empty,
  FilterTabs,
  Mono,
  Pager,
  Panel,
  qs,
  SearchForm,
  Table,
  Td,
  Th,
  When,
} from "@/components/admin/admin-ui";

export const metadata = { title: "Audit log" };

export default async function AdminAuditPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; group?: string; actor?: string; page?: string }>;
}) {
  const sp = await searchParams;
  const group = AUDIT_GROUPS.find((g) => g.key === sp.group)?.key as AuditGroup | undefined;
  const actor = sp.actor?.trim().toLowerCase() || undefined;
  const data = await listAudit({ q: sp.q, group, actor, page: Number(sp.page) || 1 });
  const link = (extra: Record<string, string | number | undefined>) =>
    qs("/admin/audit", { q: sp.q, group, actor, ...extra });
  const filtered = !!(sp.q || group || actor);

  return (
    <>
      <AdminHeader
        eyebrow="Accountability"
        title="Audit log"
        description="Every action taken in this panel: who, what, when and why. Entries are never edited or deleted, and outlive what they describe."
        actions={
          <>
            <SearchForm placeholder="Search action, admin, reason, name or ID" q={sp.q} hidden={{ group, actor }} />
            <a
              href={qs("/admin/export/audit", { q: sp.q, group, actor })}
              className="bg-card hover:bg-accent inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-sm"
            >
              <Download className="size-3.5" aria-hidden /> Export CSV
            </a>
          </>
        }
      />
      <div>
        <div className="space-y-2">
          <FilterTabs
            label="Area"
            active={group ?? "all"}
            items={[
              { key: "all", label: "Everything", href: link({ group: undefined, page: undefined }) },
              ...AUDIT_GROUPS.map((g) => ({ key: g.key, label: g.label, href: link({ group: g.key, page: undefined }) })),
            ]}
          />
          {data.actors.length > 1 && (
            <FilterTabs
              label="Admin"
              active={actor ?? "anyone"}
              items={[
                { key: "anyone", label: "Any admin", href: link({ actor: undefined, page: undefined }) },
                ...data.actors.map((a) => ({
                  key: a.email,
                  label: a.email,
                  href: link({ actor: a.email, page: undefined }),
                  count: a.count,
                })),
              ]}
            />
          )}
        </div>
      </div>
      <Panel flush>
        {data.rows.length === 0 ? (
          <Empty clearHref={filtered ? "/admin/audit" : undefined}>
            {data.total > 0 ? "This page is past the end of the list." : filtered ? "No entries match these filters." : "No entries yet."}
          </Empty>
        ) : (
          <Table className="min-w-[860px]">
            <thead>
              <tr>
                <Th>When</Th>
                <Th>What happened</Th>
                <Th>Workspace</Th>
                <Th>Reason</Th>
                <Th>By</Th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((a) => {
                const { title, detail } = describeAudit(a);
                return (
                  <tr key={a.id} className="hover:bg-muted/40">
                    <Td className="text-muted-foreground"><When date={a.createdAt} pattern="d MMM yyyy, HH:mm:ss" /></Td>
                    <Td className="max-w-96">
                      <div className="font-medium">{title}</div>
                      {detail && <div className="text-muted-foreground line-clamp-2 text-xs break-words">{detail}</div>}
                      <Mono className="text-muted-foreground text-[0.6875rem] opacity-70" >
                        {a.action}
                      </Mono>
                    </Td>
                    <Td>
                      {a.workspaceId ? (
                        a.workspaceName ? (
                          <Link href={`/admin/workspaces/${a.workspaceId}`} className="underline-offset-4 hover:underline">
                            {a.workspaceName}
                          </Link>
                        ) : (
                          <span className="text-muted-foreground">Deleted</span>
                        )
                      ) : (
                        <span className="text-muted-foreground">Platform</span>
                      )}
                    </Td>
                    <Td className="max-w-80 text-sm">{a.reason ?? <span className="text-muted-foreground">-</span>}</Td>
                    <Td className="text-xs">
                      <Link href={link({ actor: a.actorEmail, page: undefined })} className="underline-offset-4 hover:underline">
                        {a.actorEmail}
                      </Link>
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        )}
        <Pager page={data.page} total={data.total} href={(page) => link({ page })} />
      </Panel>
    </>
  );
}
