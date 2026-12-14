import Link from "next/link";
import { Download } from "lucide-react";
import { listUsers } from "@/lib/admin-data";
import { banUser, removeUser, unbanUser } from "@/lib/admin-actions";
import { ActionButton, EarlySwitch, PlanSelect, RoleSelect, YoutubeRuleSwitch } from "@/components/admin/admin-controls";
import { EARLY_FEATURES, featureLaunched, FEATURES } from "@/lib/plans";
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
  Table,
  Td,
  Th,
  truncate,
} from "@/components/admin/admin-ui";

export const metadata = { title: "Users" };

export default async function AdminUsersPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; status?: string; page?: string }>;
}) {
  const sp = await searchParams;
  const status = sp.status === "banned" ? "banned" : undefined;
  const data = await listUsers({ q: sp.q, status, page: Number(sp.page) || 1 });
  // Features still waiting on Meta/Google, each unlockable per workspace.
  const early = EARLY_FEATURES.filter((f) => !featureLaunched(f));

  return (
    <>
      <AdminHeader
        eyebrow="People"
        title="Users"
        description="Everyone with access to a workspace. Ban someone to lock them out without losing their posts."
        actions={
          <a
            href={qs("/admin/export/users", { q: sp.q, status })}
            className="bg-card hover:bg-accent inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-sm"
          >
            <Download className="size-3.5" aria-hidden /> Export CSV
          </a>
        }
      />
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <FilterTabs
          active={status ?? "all"}
          items={[
            { key: "all", label: "All", href: qs("/admin/users", { q: sp.q }), count: data.counts.all },
            { key: "banned", label: "Banned", href: qs("/admin/users", { q: sp.q, status: "banned" }), count: data.counts.banned },
          ]}
        />
        <SearchForm placeholder="Search email, name or ID" q={sp.q} hidden={{ status }} />
      </div>
      <Panel flush>
        {data.rows.length === 0 ? (
          <Empty clearHref={sp.q || status ? "/admin/users" : undefined}>
            {data.total > 0 ? "This page is past the end of the list." : sp.q || status ? "No users match these filters." : "No users yet."}
          </Empty>
        ) : (
          <Table className="min-w-[960px]">
            <thead>
              <tr>
                <Th>Person</Th>
                <Th>Workspace and plan</Th>
                <Th>Role</Th>
                {early.length > 0 && <Th>Early access</Th>}
                <Th>Last active</Th>
                <Th className="text-right">Actions</Th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((u) => (
                <tr key={u.id} className="hover:bg-muted/40">
                  <Td className="max-w-64">
                    <div className="truncate font-medium">{u.name || u.email.split("@")[0]}</div>
                    <div className="text-muted-foreground truncate text-xs" title={u.email}>{u.email}</div>
                    {u.bannedAt && (
                      <Pill tone="bad" className="mt-1.5 max-w-full">
                        <span className="truncate">Banned{u.bannedReason ? `: ${truncate(u.bannedReason, 28)}` : ""}</span>
                      </Pill>
                    )}
                  </Td>
                  <Td className="max-w-56">
                    <Link
                      href={`/admin/workspaces/${u.workspace.id}`}
                      className="block truncate underline-offset-4 hover:underline"
                      title={u.workspace.name}
                    >
                      {u.workspace.name}
                    </Link>
                    {u._count.memberships > 1 && (
                      <div className="text-muted-foreground text-xs">+{u._count.memberships - 1} more workspace{u._count.memberships === 2 ? "" : "s"}</div>
                    )}
                    {u.workspace.suspendedAt && <Pill tone="bad" className="mt-1">Workspace suspended</Pill>}
                    <div className="mt-1.5">
                      {/* The tier is the workspace's: everyone in it moves together. */}
                      <PlanSelect
                        size="sm"
                        workspaceId={u.workspace.id}
                        workspaceName={u.workspace.name}
                        plan={u.workspace.plan}
                      />
                    </div>
                  </Td>
                  <Td>
                    <div className="flex flex-col gap-2">
                      <RoleSelect userId={u.id} role={u.role} />
                      <YoutubeRuleSwitch userId={u.id} email={u.email} exempt={u.youtubeRuleExempt} />
                    </div>
                  </Td>
                  {early.length > 0 && (
                    <Td>
                      {/* For the whole workspace: everyone in it gets the feature. */}
                      <div className="flex flex-col gap-1.5">
                        {early.map((f) => (
                          <EarlySwitch
                            key={f}
                            workspaceId={u.workspace.id}
                            workspaceName={u.workspace.name}
                            feature={f}
                            label={FEATURES[f].label}
                            unlocked={u.workspace.earlyFeatures.includes(f)}
                          />
                        ))}
                      </div>
                    </Td>
                  )}
                  <Td>
                    <Ago date={u.lastSeenAt} />
                    <div className="text-muted-foreground text-xs">
                      Joined <Ago date={u.createdAt} />
                    </div>
                  </Td>
                  <Td className="text-right">
                    <span className="inline-flex flex-wrap justify-end gap-1.5">
                      {u.bannedAt ? (
                        <ActionButton
                          label="Unban"
                          action={unbanUser.bind(null, u.id)}
                          title={`Unban ${u.email}?`}
                          reason="optional"
                          confirmLabel="Unban user"
                        />
                      ) : (
                        <ActionButton
                          label="Ban"
                          destructive
                          action={banUser.bind(null, u.id)}
                          title={`Ban ${u.email}?`}
                          description="They're locked out of Cue everywhere and API keys acting as them stop working. Their posts and data stay. You can unban them later."
                          reason="required"
                          confirmLabel="Ban user"
                        />
                      )}
                      <ActionButton
                        label="Remove"
                        variant="ghost"
                        destructive
                        action={removeUser.bind(null, u.id)}
                        title={`Remove ${u.email} from Cue?`}
                        description={`Deletes their account and their access to ${u.workspace.name} for good. Only possible for people in one workspace with no posts or comments; ban them otherwise.`}
                        reason="required"
                        confirmLabel="Remove account"
                      />
                    </span>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        <Pager page={data.page} total={data.total} href={(page) => qs("/admin/users", { q: sp.q, status, page })} />
      </Panel>
      {early.length > 0 && (
        <p className="text-muted-foreground text-xs">
          Early access unlocks {early.map((f) => FEATURES[f].label).join(" or ")} for the person&apos;s whole workspace
          before Meta approves it. Their Instagram account must be an Instagram Tester on the Meta app.
        </p>
      )}
    </>
  );
}
