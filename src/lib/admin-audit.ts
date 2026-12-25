import type { Prisma } from "@prisma/client";
import { FEATURES, isOptInFeature, OPT_IN_FEATURES, PLANS } from "@/lib/plans";
import { siteTheme, SITE_THEME_KEYS } from "@/lib/site-themes";

// Plain-language versions of admin audit entries, so the log reads as
// "Changed plan: Free → Pro" instead of `workspace.plan {"from":"FREE",...}`.
// The raw action key stays visible (small, monospace) for searching.

export interface AuditLike {
  action: string;
  details: Prisma.JsonValue | null;
}

/** The audit log's filter groups, by action prefix. */
export const AUDIT_GROUPS = [
  { key: "workspace", label: "Workspaces", prefixes: ["workspace."] },
  { key: "user", label: "People", prefixes: ["user."] },
  { key: "posts", label: "Posts", prefixes: ["target."] },
  { key: "keys", label: "Keys and storage", prefixes: ["apiKey.", "storage."] },
  { key: "platform", label: "Platform", prefixes: ["platform."] },
  { key: "mailer", label: "Mailer", prefixes: ["mailer."] },
  { key: "export", label: "Exports", prefixes: ["export."] },
] as const;
export type AuditGroup = (typeof AUDIT_GROUPS)[number]["key"];

const PLATFORM = { LINKEDIN: "LinkedIn", INSTAGRAM: "Instagram", YOUTUBE: "YouTube" } as Record<string, string>;

function obj(details: Prisma.JsonValue | null): Record<string, unknown> {
  return details && typeof details === "object" && !Array.isArray(details) ? (details as Record<string, unknown>) : {};
}

function str(v: unknown): string | null {
  return typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null;
}

const plan = (p: unknown) => (typeof p === "string" && p in PLANS ? PLANS[p as keyof typeof PLANS].label : str(p) ?? "?");
const feature = (f: unknown) => {
  if (typeof f === "string" && isOptInFeature(f)) return OPT_IN_FEATURES[f].label;
  return typeof f === "string" && f in FEATURES ? FEATURES[f as keyof typeof FEATURES].label : str(f) ?? "a feature";
};
const themeName = (t: unknown) =>
  typeof t === "string" && (SITE_THEME_KEYS as readonly string[]).includes(t)
    ? siteTheme(t as (typeof SITE_THEME_KEYS)[number]).name
    : str(t) ?? "?";
const day = (v: unknown) => {
  const d = typeof v === "string" ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime())
    ? d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
    : null;
};
const plural = (n: unknown, word: string) => {
  const k = typeof n === "number" ? n : 0;
  return `${k} ${word}${k === 1 ? "" : "s"}`;
};

function targetDetail(d: Record<string, unknown>) {
  const parts = [PLATFORM[str(d.platform) ?? ""], d.bulk === true ? "in bulk" : null].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

/** A one-line title and an optional detail line for an audit entry. */
export function describeAudit(a: AuditLike): { title: string; detail: string | null } {
  const d = obj(a.details);
  const email = str(d.email);
  switch (a.action) {
    case "workspace.plan":
      return { title: "Changed plan", detail: `${plan(d.from)} → ${plan(d.to)}` };
    case "workspace.suspend":
      return { title: "Suspended workspace", detail: null };
    case "workspace.unsuspend":
      return { title: "Unsuspended workspace", detail: null };
    case "workspace.feature_on":
      return { title: `Switched on ${feature(d.feature)}`, detail: null };
    case "workspace.feature_off":
      return { title: `Switched off ${feature(d.feature)}`, detail: null };
    case "workspace.early_on":
      return { title: `Unlocked ${feature(d.feature)} early`, detail: null };
    case "workspace.early_off":
      return { title: `Locked ${feature(d.feature)} again`, detail: null };
    case "workspace.view_as_start":
      return { title: "Opened a read-only view", detail: null };
    case "workspace.view_as_stop":
      return { title: "Closed the read-only view", detail: null };
    case "workspace.note":
      return { title: "Added a note", detail: str(d.note) };
    case "workspace.delete_scheduled":
      return {
        title: `Scheduled deletion${str(d.name) ? ` of "${str(d.name)}"` : ""}`,
        detail: day(d.deleteAt) ? `Deletes for good on ${day(d.deleteAt)} unless restored` : null,
      };
    case "workspace.restore":
      return { title: "Restored workspace", detail: d.stillSuspended === true ? "Still suspended, as it was before" : "Active again" };
    case "workspace.delete": {
      const counts = `${plural(d.clients, "client")}, ${plural(d.users, "account")}, ${plural(d.mediaObjects, "media file")}`;
      return {
        title: `Deleted workspace${str(d.name) ? ` "${str(d.name)}"` : ""}`,
        detail: d.scheduled === true ? `${counts} · by the scheduled clean-up` : d.scheduledFor ? `${counts} · deleted early` : counts,
      };
    }
    case "user.ban":
      return { title: `Banned ${email ?? "a user"}`, detail: null };
    case "user.unban":
      return { title: `Unbanned ${email ?? "a user"}`, detail: null };
    case "user.role":
      return {
        title: `Changed ${email ?? "a user"}'s role`,
        detail: d.from && d.to ? `${d.from === "ADMIN" ? "Admin" : "Manager"} → ${d.to === "ADMIN" ? "Admin" : "Manager"}` : null,
      };
    case "user.youtube_rule_off":
      return { title: `Let ${email ?? "a user"} skip the YouTube rule`, detail: "API and AI posts to YouTube need no approval; YouTube data is shown" };
    case "user.youtube_rule_on":
      return {
        title: `Put ${email ?? "a user"} back under the YouTube rule`,
        detail: typeof d.postsSentForApproval === "number" ? `Waiting posts sent for approval: ${d.postsSentForApproval}` : null,
      };
    case "user.remove":
      return { title: `Removed ${email ?? "a user"}`, detail: null };
    case "target.retry":
      return { title: "Retried a failed post", detail: targetDetail(d) };
    case "target.cancel":
      return { title: "Cancelled a scheduled post", detail: targetDetail(d) };
    case "target.release":
      return { title: "Released a stuck post", detail: targetDetail(d) };
    case "apiKey.revoke":
      return { title: `Revoked API key${str(d.name) ? ` "${str(d.name)}"` : ""}`, detail: str(d.prefix) ? `${str(d.prefix)}…` : null };
    case "storage.retest":
      return { title: "Re-tested own storage", detail: d.ok === true ? "Passed" : d.ok === false ? "Failed" : null };
    case "storage.remove":
      return {
        title: "Disconnected own storage",
        detail: str(d.bucket) ? `${str(d.provider) ?? ""} bucket ${str(d.bucket)}`.trim() : null,
      };
    case "platform.pause":
      return { title: "Paused publishing everywhere", detail: null };
    case "platform.resume":
      return { title: "Resumed publishing", detail: null };
    case "platform.announce":
      return { title: "Published the banner", detail: str(d.message) };
    case "platform.announce_clear":
      return { title: "Removed the banner", detail: null };
    case "platform.theme":
      return { title: "Changed the site theme", detail: themeName(d.theme) };
    case "platform.pricing":
      return { title: "Changed plan prices", detail: priceChanges(d) };
  }
  if (a.action.startsWith("export.")) {
    return { title: `Exported ${a.action.slice(7).replace(/_/g, " ")} as CSV`, detail: plural(d.rows, "row") };
  }
  if (a.action.startsWith("mailer.")) {
    // mailer.campaign.send -> "Mailer: campaign send"
    const what = a.action.slice(7).replace(/[._]/g, " ");
    return { title: `Mailer: ${what}`, detail: str(d.name) ?? str(d.email) ?? str(d.to) };
  }
  return { title: a.action, detail: null };
}

/** "Pro ₹1,499 → ₹1" from a platform.pricing entry's details. */
function priceChanges(d: Record<string, unknown>): string | null {
  const names: Record<string, string> = { PRO: "Pro", AGENCY: "Agency" };
  const parts = Object.entries(d).flatMap(([plan, v]) => {
    const c = v as { from?: unknown; to?: unknown } | null;
    if (!names[plan] || typeof c?.from !== "number" || typeof c?.to !== "number") return [];
    return [`${names[plan]} ₹${c.from.toLocaleString("en-IN")} to ₹${c.to.toLocaleString("en-IN")}`];
  });
  return parts.length ? parts.join(", ") : null;
}
