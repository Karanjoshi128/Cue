import { getCurrentUser } from "@/lib/auth";
import {
  getApiKeys,
  getStorageSummary,
  getTeam,
  getWorkspace,
} from "@/lib/data";
import { ProfileForm } from "@/components/profile-form";
import { WorkspaceForm } from "@/components/workspace-form";
import { TeamManager } from "@/components/team-manager";
import { ApiKeysManager } from "@/components/api-keys-manager";
import { StorageManager } from "@/components/storage-manager";
import { OWN_STORAGE_ENABLED } from "@/lib/own-storage";
import {
  featuresAvailable,
  formatBytes,
  getWorkspaceUsage,
  hasFeature,
  LIMIT_LABELS,
  PLANS,
  type LimitKey,
} from "@/lib/plans";
import { ThemePicker } from "@/components/theme-picker";
import { Kbd, PageHeader } from "@/components/page-header";
import { SettingsNav } from "@/components/settings-nav";
import { AlertsToggle } from "@/components/alerts-toggle";
import { alertsConfigured } from "@/lib/alerts";
import { visibleNavItems } from "@/components/nav-items";
import { ConnectorSettings } from "@/components/connector-settings";
import { connectedApps } from "@/lib/connector/oauth";
import { requestOrigin } from "@/lib/connector/origin";
import { MCP_PATH } from "@/lib/connector/config";
import { BillingPanel, type BillingSummary } from "@/components/billing-panel";
import { currentSubscription } from "@/lib/billing";
import { paymentsConfigured } from "@/lib/razorpay";

export const dynamic = "force-dynamic";

function Section({
  id,
  title,
  description,
  children,
}: {
  id: string;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <section
      id={id}
      className="bg-card scroll-mt-24 rounded-2xl border shadow-[0_1px_2px_0_rgb(20_20_40/0.04)]"
    >
      <div className="border-b px-5 py-4 sm:px-6">
        <h2 className="text-[0.9375rem] font-semibold tracking-tight">{title}</h2>
        <p className="text-muted-foreground mt-0.5 text-sm">{description}</p>
      </div>
      <div className="px-5 py-5 sm:px-6">{children}</div>
    </section>
  );
}

export default async function SettingsPage() {
  const [user, team, workspace, storage] = await Promise.all([
    getCurrentUser(),
    getTeam(),
    getWorkspace(),
    getStorageSummary(),
  ]);
  const isAdmin = user?.role === "ADMIN";
  const now = new Date().getTime();
  const apiAllowed = !workspace || hasFeature(workspace, "api");
  // Admin-only: getApiKeys() itself refuses non-admins, so don't ask.
  const apiKeys = isAdmin && apiAllowed ? await getApiKeys() : [];
  const usage = workspace ? await getWorkspaceUsage(workspace.id) : null;
  const [apps, origin] = await Promise.all([
    user && apiAllowed ? connectedApps(user.id) : [],
    requestOrigin(),
  ]);
  // The tier belongs to the workspace in view, not to the person.
  const plan = workspace ? PLANS[workspace.plan] : null;
  const sub = workspace ? await currentSubscription(workspace.id) : null;
  const billing: BillingSummary | null = sub
    ? {
        plan: PLANS[sub.plan].label,
        period: sub.period,
        status: sub.status,
        currentEnd: sub.currentEnd?.toISOString() ?? null,
        cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
      }
    : null;

  const sections = [
    { id: "account", label: "Account" },
    { id: "workspace", label: "Workspace" },
    { id: "team", label: "Team" },
    { id: "plan", label: "Plan and usage" },
    { id: "storage", label: "Media storage" },
    ...(apiAllowed ? [{ id: "connector", label: "Claude and ChatGPT" }] : []),
    ...(isAdmin ? [{ id: "api-keys", label: "API keys" }] : []),
    { id: "appearance", label: "Appearance" },
    { id: "shortcuts", label: "Shortcuts" },
  ];

  return (
    <div className="mx-auto max-w-5xl space-y-10">
      <PageHeader
        eyebrow={
          <>
            Settings
            <span className="text-border">/</span>
            {workspace?.name ?? "Workspace"}
          </>
        }
        title={
          <>
            Make it <em>yours.</em>
          </>
        }
        description="Your account, the workspace, who's on the team, where media lives, and how Cue looks."
      />

      <div className="grid gap-8 lg:grid-cols-[11rem_1fr]">
        <nav
          aria-label="Settings sections"
          className="hidden lg:sticky lg:top-24 lg:block lg:self-start"
        >
          <SettingsNav sections={sections} />
        </nav>

        <div className="min-w-0 space-y-6">
          <Section
            id="account"
            title="Account"
            description="How you appear to teammates in notes and approvals."
          >
            <ProfileForm
              name={user?.name ?? ""}
              email={user?.email ?? "-"}
              role={user?.role ?? "MANAGER"}
              plan={plan?.label}
            />
            {/* Alerts go to admins, so only they see the switch. */}
            {isAdmin && (
              <div className="mt-5">
                <AlertsToggle enabled={user?.emailAlerts ?? true} configured={alertsConfigured()} />
              </div>
            )}
          </Section>

          <Section
            id="workspace"
            title="Workspace"
            description={
              isAdmin
                ? "The name your team sees. Only admins can change it."
                : "The workspace you belong to."
            }
          >
            <WorkspaceForm name={workspace?.name ?? "-"} isAdmin={isAdmin} />
          </Section>

          <Section
            id="team"
            title="Team"
            description="Invite people by email. They join when they sign in with that address and accept."
          >
            <TeamManager
              members={team.members.map((u) => ({
                id: u.id,
                name: u.name,
                email: u.email,
                role: u.role,
                lastSeenAt: u.lastSeenAt?.toISOString() ?? null,
              }))}
              invites={team.invites.map((i) => ({
                id: i.id,
                email: i.email,
                role: i.role,
                expiresAt: i.expiresAt.toISOString(),
                expired: i.expiresAt.getTime() <= now,
                lastSentAt: i.lastSentAt?.toISOString() ?? null,
                invitedBy: i.invitedBy?.name || i.invitedBy?.email || null,
              }))}
              currentUserId={user?.id ?? ""}
              isAdmin={isAdmin}
            />
          </Section>

          <Section
            id="plan"
            title="Plan and usage"
            description={
              plan
                ? billing
                  ? `Your workspace is on the ${plan.label} plan.`
                  : `Your workspace is on the ${plan.label} plan. To change it, contact Cue support.`
                : "Your workspace's plan and how much of it is used."
            }
          >
            {usage && plan && (
              <dl className="grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2">
                {(Object.keys(LIMIT_LABELS) as LimitKey[]).map((key) => {
                  const limit = plan.limits[key];
                  const fmt = (n: number) =>
                    key === "storageBytes" ? formatBytes(n) : String(n);
                  return (
                    <div key={key} className="flex items-center justify-between gap-4">
                      <dt className="text-muted-foreground">{LIMIT_LABELS[key]}</dt>
                      <dd className="font-mono text-xs tabular-nums">
                        {fmt(usage[key])}
                        <span className="text-muted-foreground">
                          {" "}/ {limit === null ? "no limit" : fmt(limit)}
                        </span>
                      </dd>
                    </div>
                  );
                })}
              </dl>
            )}
            <BillingPanel
              billing={billing}
              canManage={isAdmin}
              canUpgrade={workspace?.plan === "FREE" && paymentsConfigured()}
            />
          </Section>

          <Section
            id="storage"
            title="Media storage"
            description={
              isAdmin && OWN_STORAGE_ENABLED
                ? "Where uploaded images, videos and documents are kept: Cue's storage, or your own bucket. Videos are deleted 7 days after their post goes live."
                : "Where uploaded images, videos and documents are kept. Videos are deleted 7 days after their post goes live."
            }
          >
            <StorageManager
              summary={storage}
              isAdmin={isAdmin}
              offered={OWN_STORAGE_ENABLED}
              customAllowed={!workspace || hasFeature(workspace, "custom_storage")}
            />
          </Section>

          {apiAllowed && (
            <Section
              id="connector"
              title="Claude and ChatGPT"
              description="Let an AI assistant draft, schedule and check posts for you, as you."
            >
              <ConnectorSettings mcpUrl={`${origin}${MCP_PATH}`} apps={apps} />
            </Section>
          )}

          {isAdmin && (
            <Section
              id="api-keys"
              title="API keys"
              description="Let scripts and automations create and schedule posts through the API."
            >
              {!apiAllowed ? (
                <p className="text-muted-foreground text-sm">
                  API access is turned off for this workspace. Contact Cue
                  support if you need it.
                </p>
              ) : (
              <ApiKeysManager
                keys={apiKeys.map((k) => ({
                  id: k.id,
                  name: k.name,
                  prefix: k.prefix,
                  lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
                  revokedAt: k.revokedAt?.toISOString() ?? null,
                  createdAt: k.createdAt.toISOString(),
                  createdBy: k.user.name ?? k.user.email,
                }))}
              />
              )}
            </Section>
          )}

          <Section
            id="appearance"
            title="Appearance"
            description="Paper for daylight, control room for late nights. Saved on this device."
          >
            <ThemePicker />
          </Section>

          <Section
            id="shortcuts"
            title="Keyboard shortcuts"
            description="Move around Cue without reaching for the mouse."
          >
            <dl className="grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2">
              <div className="flex items-center justify-between gap-4">
                <dt className="text-muted-foreground">Command menu</dt>
                <dd className="flex gap-1">
                  <Kbd>Ctrl</Kbd>
                  <Kbd>K</Kbd>
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt className="text-muted-foreground">New post</dt>
                <dd>
                  <Kbd>N</Kbd>
                </dd>
              </div>
              {visibleNavItems(featuresAvailable(workspace)).map((n) => (
                <div key={n.href} className="flex items-center justify-between gap-4">
                  <dt className="text-muted-foreground">Go to {n.label}</dt>
                  <dd className="flex gap-1">
                    <Kbd>G</Kbd>
                    <Kbd>{n.key.toUpperCase()}</Kbd>
                  </dd>
                </div>
              ))}
            </dl>
            <p className="text-muted-foreground mt-4 text-xs">
              On a Mac, use <Kbd>⌘</Kbd> in place of <Kbd>Ctrl</Kbd>.
            </p>
          </Section>
        </div>
      </div>
    </div>
  );
}
