"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { motion } from "framer-motion";
import { useTheme } from "next-themes";
import type { Platform } from "@prisma/client";
import { Logo, LogoMark } from "@/components/brand/logo";
import { navGroupsFor, isActive } from "@/components/nav-items";
import { useNavItems } from "@/components/nav-features";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/page-header";
import { Countdown } from "@/components/fx/countdown";
import { ClientDot, PlatformIcon } from "@/components/post-bits";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { switchWorkspace } from "@/lib/actions";
import { toast } from "sonner";
import {
  Check,
  ChevronsUpDown,
  LifeBuoy,
  LogOut,
  Monitor,
  Moon,
  Plus,
  Settings2,
  ShieldCheck,
  Sun,
} from "lucide-react";

export interface NextCueData {
  id: string;
  label: string;
  scheduledAt: string;
  when: string;
  clientName: string;
  clientColor: string | null;
  platforms: Platform[];
}

export interface ShellUser {
  name: string | null;
  email: string;
  role: string;
  /** Runs the whole platform: gets a link to /admin. */
  isPlatformAdmin?: boolean;
  /** The workspace being worked in, and every one they belong to. */
  workspaceId?: string;
  /** The current workspace's plan (FREE, PRO, AGENCY or UNLIMITED). */
  workspacePlan?: string;
  workspaces?: { id: string; name: string; role: string; suspended: boolean }[];
}

/** The current workspace's plan, beside the name in the account menu. */
function PlanBadge({ plan }: { plan: string }) {
  const paid = plan === "PRO" || plan === "AGENCY" || plan === "UNLIMITED";
  return (
    <span
      title={`This workspace is on the ${plan.charAt(0) + plan.slice(1).toLowerCase()} plan`}
      className={cn(
        "shrink-0 rounded-full px-2 py-0.5 font-mono text-[0.625rem] font-semibold tracking-wider",
        paid ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground",
      )}
    >
      {plan}
    </span>
  );
}

async function goToWorkspace(id: string) {
  const res = await switchWorkspace(id);
  if (!res.ok) return void toast.error(res.error);
  // A hard navigation: every page and the client scope belong to the old workspace.
  window.location.href = "/dashboard";
}

export function initialsOf(user: ShellUser) {
  const source = user.name?.trim() || user.email.split("@")[0];
  const words = source.split(/[\s._-]+/).filter(Boolean);
  return (
    (words.length > 1 ? words[0][0] + words[1][0] : source.slice(0, 2)) || "?"
  ).toUpperCase();
}

/** The grouped navigation list. `compact` renders the icon-only rail. */
export function NavList({
  compact = false,
  onNavigate,
  layoutGroup = "nav",
}: {
  compact?: boolean;
  onNavigate?: () => void;
  layoutGroup?: string;
}) {
  const pathname = usePathname();
  const navItems = useNavItems();
  // The section the pointer or keyboard is on (see `warm` below).
  const [intent, setIntent] = useState<string | null>(null);

  return (
    <div className="flex flex-col gap-5">
      {navGroupsFor(navItems).map((group, gi) => (
        <div key={group.key}>
          <div
            className={cn(
              "label-caps px-3 pb-2",
              compact && "xl:block hidden",
            )}
          >
            {group.label}
          </div>
          {compact && gi > 0 && (
            <div className="bg-border mx-auto mb-3 h-px w-6 xl:hidden" />
          )}
          <ul className="space-y-0.5">
            {navItems
              .filter((i) => i.group === group.key)
              .map((item) => {
                const active = isActive(pathname, item.href);
                // While a section is hovered or focused, its link loads the
                // whole page (prefetch={true}), not just the loading skeleton
                // a link loads by itself, so the click shows it at once. It's
                // kept for staleTimes.static (next.config.ts). Not the engage
                // pages: opening Link in bio can call Instagram.
                const warm = item.group !== "engage" && !active;
                const on = warm ? () => setIntent(item.href) : undefined;
                const off = warm ? () => setIntent(null) : undefined;
                const link = (
                  <Link
                    href={item.href}
                    prefetch={warm && intent === item.href ? true : null}
                    onClick={onNavigate}
                    onMouseEnter={on}
                    onMouseLeave={off}
                    onFocus={on}
                    onBlur={off}
                    onTouchStart={on}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "group/nav relative flex h-9 items-center gap-3 rounded-lg px-3 text-[0.8125rem] font-medium transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/30",
                      compact && "justify-center px-0 xl:justify-start xl:px-3",
                      active
                        ? "text-sidebar-accent-foreground"
                        : "text-muted-foreground hover:bg-accent hover:text-foreground",
                    )}
                  >
                    {active && (
                      <motion.span
                        layoutId={`${layoutGroup}-active`}
                        className="bg-sidebar-accent absolute inset-0 rounded-lg"
                        transition={{ type: "spring", stiffness: 520, damping: 42 }}
                      />
                    )}
                    <item.icon
                      className={cn(
                        "relative size-[1.05rem] transition-colors",
                        active ? "text-primary" : "group-hover/nav:text-foreground",
                      )}
                    />
                    <span className={cn("relative", compact && "hidden xl:inline")}>
                      {item.label}
                    </span>
                  </Link>
                );
                return (
                  <li key={item.href}>
                    {compact ? (
                      <Tooltip>
                        <TooltipTrigger render={link} />
                        <TooltipContent side="right" className="xl:hidden">
                          {item.label}
                        </TooltipContent>
                      </Tooltip>
                    ) : (
                      link
                    )}
                  </li>
                );
              })}
          </ul>
        </div>
      ))}
    </div>
  );
}

/** The live "next cue" card: what goes out next, and how long until it does. */
export function NextCueCard({
  cue,
  onNavigate,
  className,
}: {
  cue: NextCueData | null;
  onNavigate?: () => void;
  className?: string;
}) {
  if (!cue) {
    return (
      <div
        className={cn(
          "rounded-xl border border-dashed p-3.5",
          className,
        )}
      >
        <div className="label-caps flex items-center gap-1.5">
          <span className="tally text-muted-foreground/40" />
          Next cue
        </div>
        <p className="mt-2 text-sm font-medium">Nothing on standby</p>
        <Link
          href="/composer"
          onClick={onNavigate}
          className="text-primary mt-0.5 inline-block text-xs font-medium hover:underline"
        >
          Schedule a post
        </Link>
      </div>
    );
  }

  return (
    <Link
      href={`/composer?edit=${cue.id}`}
      onClick={onNavigate}
      className={cn(
        "border-beam bg-surface hover:bg-accent block rounded-xl p-3.5 transition-colors",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="label-caps flex items-center gap-1.5">
          <span className="tally text-standby" data-live="true" />
          Next cue
        </span>
        <span className="text-muted-foreground flex items-center gap-1">
          {cue.platforms.map((p) => (
            <PlatformIcon key={p} platform={p} className="size-3" />
          ))}
        </span>
      </div>
      <Countdown
        to={cue.scheduledAt}
        className="mt-2 block text-[1.4rem] leading-none font-medium tracking-tight"
      />
      <div className="text-muted-foreground mt-1.5 truncate font-mono text-[0.6875rem] tracking-wide uppercase">
        {cue.when}
      </div>
      <div className="mt-3 flex items-center gap-2 text-xs font-medium">
        <ClientDot color={cue.clientColor} />
        <span className="truncate">{cue.clientName}</span>
      </div>
      <p className="text-muted-foreground mt-1 line-clamp-2 text-xs leading-relaxed">
        {cue.label}
      </p>
    </Link>
  );
}

/** Account menu: identity, settings, theme, sign out. */
export function UserMenu({
  user,
  workspaceName,
  compact = false,
}: {
  user: ShellUser;
  workspaceName: string;
  compact?: boolean;
}) {
  const { theme, setTheme } = useTheme();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className={cn(
          "hover:bg-sidebar-accent flex w-full items-center gap-2.5 rounded-xl p-1.5 text-left outline-none transition-colors hover:shadow-[0_0_0_1px_var(--sidebar-border)] focus-visible:ring-3 focus-visible:ring-ring/30 aria-expanded:bg-sidebar-accent",
          compact && "justify-center xl:justify-start",
        )}
        aria-label="Account menu"
      >
        <span className="bg-primary text-primary-foreground grid size-8 shrink-0 place-items-center rounded-full text-[0.6875rem] font-bold tracking-wide">
          {initialsOf(user)}
        </span>
        <span className={cn("min-w-0 flex-1", compact && "hidden xl:block")}>
          <span className="block truncate text-[0.8125rem] font-medium leading-tight">
            {user.name || user.email.split("@")[0]}
          </span>
          <span className="text-muted-foreground block truncate text-xs leading-tight">
            {workspaceName}
          </span>
        </span>
        <ChevronsUpDown
          className={cn(
            "text-muted-foreground size-3.5 shrink-0",
            compact && "hidden xl:block",
          )}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-60">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="font-normal">
            <span className="flex items-center gap-2">
              <span className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">
                {user.name || "Signed in"}
              </span>
              {user.workspacePlan && <PlanBadge plan={user.workspacePlan} />}
            </span>
            <span className="block truncate">{user.email}</span>
          </DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        {user.workspaces && (
          <>
            <DropdownMenuGroup>
              <DropdownMenuLabel>Workspaces</DropdownMenuLabel>
              {user.workspaces.map((w) => {
                const current = w.id === user.workspaceId;
                return (
                  <DropdownMenuItem
                    key={w.id}
                    disabled={w.suspended}
                    onClick={() => !current && void goToWorkspace(w.id)}
                  >
                    <span className="bg-muted grid size-5 shrink-0 place-items-center rounded font-mono text-[0.5625rem] font-semibold uppercase">
                      {w.name.slice(0, 2)}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{w.name}</span>
                    {w.suspended ? (
                      <span className="text-muted-foreground text-[0.625rem]">Suspended</span>
                    ) : current ? (
                      <Check className="text-primary" />
                    ) : null}
                  </DropdownMenuItem>
                );
              })}
              <DropdownMenuItem render={<Link href="/onboarding?create=1" />}>
                <Plus /> Create a workspace
              </DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuItem render={<Link href="/guide" prefetch={false} />}>
          <LifeBuoy /> Help & guide
        </DropdownMenuItem>
        <DropdownMenuItem render={<Link href="/settings" />}>
          <Settings2 /> Settings
        </DropdownMenuItem>
        {user.isPlatformAdmin && (
          <DropdownMenuItem render={<Link href="/admin" />}>
            <ShieldCheck /> Admin panel
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>Theme</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={theme ?? "system"}
            onValueChange={(v) => setTheme(String(v))}
          >
            <DropdownMenuRadioItem value="light">
              <Sun /> Light
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="dark">
              <Moon /> Dark
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="system">
              <Monitor /> System
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        {/* A plain anchor: sign-out is a GET handler, so it must never be prefetched. */}
        <DropdownMenuItem render={<a href="/logout" />}>
          <LogOut /> Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function AppSidebar({
  nextCue,
  user,
  workspaceName,
}: {
  nextCue: NextCueData | null;
  user: ShellUser;
  workspaceName: string;
}) {
  const pathname = usePathname();
  // sticky + an explicit height pins the rail to the viewport; without the
  // height, align-items:stretch grows it with the page and it scrolls along.
  // The rail is a card floating on the canvas, like the top bar beside it.
  return (
    <aside className="sticky top-0 hidden h-dvh shrink-0 py-2 pl-2 shell:flex shell:w-21 shell-xl:w-64">
      {/* min-w-0: without it this flex item grows to its widest unbreakable
          line (a long workspace name in the account row) and spills over the page. */}
      <div className="bg-sidebar flex min-h-0 min-w-0 flex-1 flex-col rounded-2xl border px-2.5 py-3 xl:px-3.5">
      <div className="flex h-10 items-center justify-center px-2 xl:justify-start">
        <Link href="/dashboard" aria-label="Cue dashboard" className="rounded-md outline-none focus-visible:ring-3 focus-visible:ring-ring/30">
          <span className="xl:hidden">
            <LogoMark size={30} />
          </span>
          <span className="hidden xl:block">
            <Logo className="h-8 w-auto" />
          </span>
        </Link>
      </div>

      <Button
        render={<Link href="/composer" />}
        className="mt-5 h-10 w-full justify-center px-0 xl:justify-between xl:px-3"
        aria-label="New post"
      >
        <span className="flex items-center gap-2">
          <Plus className="size-4" />
          <span className="hidden xl:inline">New post</span>
        </span>
        <Kbd className="hidden border-white/20 bg-white/15 text-white/90 shadow-none xl:inline-flex">
          N
        </Kbd>
      </Button>

      <nav aria-label="Main" className="mt-7 flex-1 overflow-y-auto">
        <NavList compact />
      </nav>

      {/* The dashboard leads with its own, larger next-cue card. Only on
          screens tall enough (56rem) for the whole menu plus the card;
          otherwise it squeezes the menu and the Manage links get cut off. */}
      {pathname !== "/dashboard" && (
        <NextCueCard
          cue={nextCue}
          className="mb-3 hidden [@media(min-width:80rem)_and_(min-height:56rem)]:block"
        />
      )}

      <UserMenu user={user} workspaceName={workspaceName} compact />
      </div>
    </aside>
  );
}
