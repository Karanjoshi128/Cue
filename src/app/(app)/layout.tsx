import { redirect } from "next/navigation";
import { format } from "date-fns";
import type { Platform } from "@prisma/client";
import { AppSidebar, type NextCueData } from "@/components/app-sidebar";
import { AppTopbar } from "@/components/app-topbar";
import { AppBanners } from "@/components/app-banners";
import { SignInUnreachable } from "@/components/sign-in-unreachable";
import { TooltipProvider } from "@/components/ui/tooltip";
import { getAuth, getMyWorkspaces } from "@/lib/auth";
import { decrypt } from "@/lib/crypto";
import { pendingInvitesFor } from "@/lib/invites";
import { getClientOptions, getNextCue, getWorkspace } from "@/lib/data";
import { getScopeClientId } from "@/lib/client-scope";
import { getTimeZone } from "@/lib/timezone-server";
import { zoned } from "@/lib/timezone";
import { getPlatformSettings } from "@/lib/platform-settings";
import { isPlatformAdminEmail } from "@/lib/platform-admin";
import { HELP_GUIDES } from "@/lib/help";
import { featuresAvailable } from "@/lib/plans";
import { NavFeaturesProvider } from "@/components/nav-features";

// Titles and search words for the command palette's Help group.
const HELP_TOPICS = HELP_GUIDES.map((g) => ({
  slug: g.slug,
  title: g.title,
  keywords: g.keywords.join(" "),
}));

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const auth = await getAuth();
  if (auth.unreachable) return <SignInUnreachable />;
  const { user, email, needsOnboarding, blocked, viewAs } = auth;

  // Banned, or the workspace is suspended: a notice, not a login loop.
  if (blocked) redirect("/locked");
  if (!user) {
    // Authenticated but no workspace yet → onboarding; otherwise → login.
    redirect(needsOnboarding ? "/onboarding" : "/login");
  }

  const scopeClientId = await getScopeClientId();
  const [clients, workspace, cue, timeZone, platform, workspaces, invites] = await Promise.all([
    getClientOptions(),
    getWorkspace(),
    getNextCue(scopeClientId),
    getTimeZone(),
    getPlatformSettings(),
    // Not while viewing someone else's workspace: these would be theirs.
    viewAs ? Promise.resolve([]) : getMyWorkspaces(user.id),
    viewAs ? Promise.resolve([]) : pendingInvitesFor(user.email),
  ]);
  const memberOf = new Set(workspaces.map((w) => w.id));
  const openInvites = invites
    .filter((i) => !memberOf.has(i.workspaceId))
    .map((i) => ({
      token: decrypt(i.tokenEnc),
      workspaceName: i.workspace.name,
      from: i.invitedBy?.name || i.invitedBy?.email || null,
    }));

  const nextCue: NextCueData | null =
    cue?.scheduledAt
      ? {
          id: cue.id,
          label: cue.title || cue.body,
          scheduledAt: cue.scheduledAt.toISOString(),
          when: format(cue.scheduledAt, "EEE d MMM · h:mm a", {
            in: zoned(timeZone),
          }),
          clientName: cue.client.name,
          clientColor: cue.client.color,
          platforms: [
            ...new Set(cue.targets.map((t) => t.platform)),
          ] as Platform[],
        }
      : null;

  const shellUser = {
    name: user.name,
    email: user.email,
    role: user.role,
    // Hidden while viewing a workspace: the shell is showing someone else.
    isPlatformAdmin: !viewAs && isPlatformAdminEmail(email),
    workspaceId: user.workspaceId,
    workspacePlan: workspace?.plan,
    workspaces: viewAs ? undefined : workspaces,
  };
  const workspaceName = workspace?.name ?? "Workspace";

  return (
    <NavFeaturesProvider value={featuresAvailable(workspace)}>
    <TooltipProvider delay={300}>
      <div className="bg-canvas min-h-dvh shell:flex">
        <AppSidebar
          nextCue={nextCue}
          user={shellUser}
          workspaceName={workspaceName}
        />
        <div className="min-w-0 flex-1 shell:p-2">
          {/* The working column: the top bar card and the page, on the canvas.
              On md+ it is its own scroll container, so the rail never moves. */}
          <div
            id="app-panel"
            className="bg-background flex min-h-dvh flex-col shell:h-[calc(100dvh-1rem)] shell:min-h-0 shell:overflow-y-auto"
          >
            <a
              href="#main"
              className="bg-primary text-primary-foreground sr-only z-50 rounded-lg px-3 py-2 text-sm font-medium focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
            >
              Skip to content
            </a>
            <AppBanners
              viewAs={viewAs ? { workspaceName: viewAs.workspaceName, expiresAt: viewAs.expiresAt } : null}
              paused={platform.publishingPaused}
              invites={openInvites}
              announcement={
                platform.announcement && platform.announcementAt
                  ? {
                      text: platform.announcement,
                      tone: platform.announcementTone,
                      at: platform.announcementAt.toISOString(),
                    }
                  : null
              }
            />
            <AppTopbar
              user={shellUser}
              workspaceName={workspaceName}
              clients={clients}
              scopeClientId={scopeClientId}
              nextCue={nextCue}
              helpTopics={HELP_TOPICS}
            />
            <main id="main" tabIndex={-1} className="flex-1 px-4 pt-7 pb-16 outline-none sm:px-6 shell:px-2 shell:pt-7">
              {children}
            </main>
          </div>
        </div>
      </div>
    </TooltipProvider>
    </NavFeaturesProvider>
  );
}
