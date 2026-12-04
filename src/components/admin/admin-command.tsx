"use client";

import { useEffect, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Command } from "cmdk";
import {
  Building2,
  CornerDownLeft,
  FileText,
  KeyRound,
  Loader2,
  Plug,
  Search,
  User,
} from "lucide-react";
import { adminSearch, type AdminSearchHit } from "@/lib/admin-actions";
import { ADMIN_NAV } from "@/components/admin/admin-nav";
import { Kbd } from "@/components/page-header";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

const KIND = {
  workspace: { label: "Workspaces", icon: Building2 },
  user: { label: "People", icon: User },
  account: { label: "Connected accounts", icon: Plug },
  apiKey: { label: "API keys", icon: KeyRound },
  post: { label: "Posts", icon: FileText },
} as const;

const itemClass =
  "flex min-h-10 cursor-default items-center gap-3 rounded-lg px-3 py-1.5 text-sm text-foreground/85 outline-none select-none data-[selected=true]:bg-accent data-[selected=true]:text-foreground [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground";
const groupClass =
  "px-1 pb-1 [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pt-3 [&_[cmdk-group-heading]]:pb-1.5 [&_[cmdk-group-heading]]:font-mono [&_[cmdk-group-heading]]:text-[0.6875rem] [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:tracking-[0.08em] [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group-heading]]:uppercase";

function isTyping(target: EventTarget | null) {
  const el = target as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
}

function useModKey() {
  return useSyncExternalStore(
    () => () => {},
    () => (/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K"),
    () => "⌘K",
  );
}

/**
 * Ctrl+K (or "/") search across the whole platform: paste an email, a name or
 * any ID and jump to the workspace it belongs to. Also jumps between pages.
 */
export function AdminCommand() {
  const router = useRouter();
  const modKey = useModKey();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<AdminSearchHit[]>([]);
  const [searching, startSearch] = useTransition();
  const latest = useRef(0);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
      } else if (e.key === "/" && !e.metaKey && !e.ctrlKey && !isTyping(e.target)) {
        e.preventDefault();
        setOpen(true);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Debounced server search; only the latest answer is shown.
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) return;
    const ticket = ++latest.current;
    const t = window.setTimeout(() => {
      startSearch(async () => {
        const res = await adminSearch(q).catch(() => []);
        if (ticket === latest.current) setHits(res);
      });
    }, 180);
    return () => window.clearTimeout(t);
  }, [query]);

  const q = query.trim().toLowerCase();
  const pages = ADMIN_NAV.filter((n) => !q || n.label.toLowerCase().includes(q));
  const shownHits = q.length >= 2 ? hits : [];

  function go(href: string) {
    setOpen(false);
    setQuery("");
    setHits([]);
    router.push(href);
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="text-muted-foreground hover:text-foreground bg-card hidden h-8 w-64 items-center gap-2 rounded-lg px-2.5 text-[0.8125rem] shadow-[0_0_0_1px_var(--border)] transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/30 md:flex"
      >
        <Search className="size-3.5" aria-hidden />
        <span className="flex-1 text-left">Search email, name or ID…</span>
        <Kbd>{modKey}</Kbd>
      </button>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Search"
        className="hover:bg-accent grid size-8 place-items-center rounded-lg md:hidden"
      >
        <Search className="size-4" />
      </button>

      <Dialog
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) {
            setQuery("");
            setHits([]);
          }
        }}
      >
        <DialogContent
          showCloseButton={false}
          className="top-[14vh] max-w-[calc(100%-2rem)] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-xl"
        >
          <DialogTitle className="sr-only">Search the admin panel</DialogTitle>
          <Command loop shouldFilter={false} className="flex flex-col">
            <div className="flex items-center gap-3 border-b px-4">
              {searching ? (
                <Loader2 className="text-muted-foreground size-4 shrink-0 animate-spin" aria-hidden />
              ) : (
                <Search className="text-muted-foreground size-4 shrink-0" aria-hidden />
              )}
              <Command.Input
                autoFocus
                value={query}
                onValueChange={setQuery}
                placeholder="Workspace, email, account, key prefix or any ID…"
                className="placeholder:text-muted-foreground h-13 w-full bg-transparent text-[0.9375rem] outline-none"
              />
              <Kbd>Esc</Kbd>
            </div>
            <Command.List className="max-h-[min(60vh,28rem)] overflow-y-auto overscroll-contain py-1">
              {q.length >= 2 && !searching && shownHits.length === 0 && pages.length === 0 && (
                <p className="text-muted-foreground py-10 text-center text-sm">Nothing matches &ldquo;{query.trim()}&rdquo;.</p>
              )}
              {(Object.keys(KIND) as AdminSearchHit["kind"][]).map((kind) => {
                const group = shownHits.filter((h) => h.kind === kind);
                if (!group.length) return null;
                const Icon = KIND[kind].icon;
                return (
                  <Command.Group key={kind} heading={KIND[kind].label} className={groupClass}>
                    {group.map((h) => (
                      <Command.Item key={`${kind}-${h.id}`} value={`${kind}-${h.id}`} className={itemClass} onSelect={() => go(h.href)}>
                        <Icon />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{h.title}</span>
                          <span className="text-muted-foreground block truncate text-xs">{h.subtitle}</span>
                        </span>
                      </Command.Item>
                    ))}
                  </Command.Group>
                );
              })}
              {pages.length > 0 && (
                <Command.Group heading="Go to" className={groupClass}>
                  {pages.map((n) => (
                    <Command.Item key={n.href} value={`page-${n.href}`} className={itemClass} onSelect={() => go(n.href)}>
                      <n.icon /> {n.label}
                    </Command.Item>
                  ))}
                </Command.Group>
              )}
            </Command.List>
            <div className="text-muted-foreground bg-muted/40 flex items-center gap-4 border-t px-4 py-2.5 text-xs">
              <span className="flex items-center gap-1.5">
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd> to move
              </span>
              <span className="flex items-center gap-1.5">
                <Kbd>
                  <CornerDownLeft className="size-2.5" />
                </Kbd>{" "}
                to open
              </span>
              <span className="ml-auto hidden sm:inline">Posts match by exact ID only</span>
            </div>
          </Command>
        </DialogContent>
      </Dialog>
    </>
  );
}
