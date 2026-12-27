import Link from "next/link";
import { format, formatDistanceToNowStrict } from "date-fns";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Building2,
  CheckCircle2,
  CircleDashed,
  KeyRound,
  OctagonX,
  Plug,
  Search,
  Send,
  ShieldCheck,
  UserPlus,
  Users,
} from "lucide-react";
import type { Prisma } from "@prisma/client";
import { describeAudit } from "@/lib/admin-audit";
import { cn } from "@/lib/utils";
import { formatBytes } from "@/lib/plans";
import { PAGE_SIZE, type AccountHealth, type TimelineEvent, type TimelineKind } from "@/lib/admin-data";
import { getTimeZone } from "@/lib/timezone-server";
import { zoned } from "@/lib/timezone";

// Presentational pieces shared by the admin pages. Server components only.

export function AdminHeader({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: React.ReactNode;
  title: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4">
      <div className="min-w-0 space-y-2">
        {eyebrow && <div className="label-caps flex flex-wrap items-center gap-2">{eyebrow}</div>}
        <h1 className="headline text-[1.75rem] sm:text-[2.25rem]">{title}</h1>
        {description && (
          <p className="text-muted-foreground max-w-2xl text-sm leading-relaxed text-pretty">{description}</p>
        )}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Panel({
  title,
  description,
  actions,
  children,
  className,
  id,
  flush,
}: {
  title?: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  id?: string;
  /** No inner padding: for tables that run edge to edge. */
  flush?: boolean;
}) {
  return (
    <section id={id} className={cn("bg-card min-w-0 scroll-mt-24 rounded-2xl border", className)}>
      {(title || actions) && (
        <div className="flex flex-wrap items-start justify-between gap-3 border-b px-4 py-3.5 sm:px-5">
          <div className="min-w-0">
            {title && <h2 className="text-[0.9375rem] font-semibold tracking-tight">{title}</h2>}
            {description && <p className="text-muted-foreground mt-0.5 text-sm">{description}</p>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      <div className={flush ? "" : "px-4 py-4 sm:px-5"}>{children}</div>
    </section>
  );
}

/** One headline number. Values wear text ink; status rides on the icon + note. */
export function StatTile({
  label,
  value,
  note,
  href,
  tone,
  spark,
}: {
  label: string;
  value: React.ReactNode;
  note?: React.ReactNode;
  href?: string;
  tone?: "good" | "warn" | "bad";
  /** A small trend beside the value: one number per day, oldest first. */
  spark?: { values: number[]; days: string[]; label: string };
}) {
  const body = (
    <>
      <div className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
        {tone && <ToneIcon tone={tone} />}
        {label}
      </div>
      <div className="mt-2 flex items-end justify-between gap-3">
        <div className="font-mono text-[1.75rem] leading-none font-semibold tracking-tight tabular-nums">{value}</div>
        {spark && <Sparkline {...spark} />}
      </div>
      {note && <div className="text-muted-foreground mt-2 text-xs">{note}</div>}
    </>
  );
  const cls = "bg-card block rounded-2xl border p-4 transition-colors";
  return href ? (
    <Link href={href} className={cn(cls, "hover:border-foreground/25 outline-none focus-visible:ring-3 focus-visible:ring-ring/30")}>
      {body}
    </Link>
  ) : (
    <div className={cls}>{body}</div>
  );
}

const shortDay = (iso: string) => format(new Date(`${iso}T00:00:00Z`), "d MMM", { in: zoned("UTC") });

/**
 * A tiny trend line for a stat tile: the days in the muted ink, today's
 * point in the foreground. No axes; hovering a day shows its count, and the
 * accessible name gives the range and total.
 */
export function Sparkline({ values, days, label }: { values: number[]; days: string[]; label: string }) {
  const W = 84;
  const H = 26;
  const pad = 3;
  const max = Math.max(1, ...values);
  const step = values.length > 1 ? (W - pad * 2) / (values.length - 1) : 0;
  const x = (i: number) => pad + i * step;
  const y = (v: number) => H - pad - (v / max) * (H - pad * 2);
  const points = values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const last = values.length - 1;
  const total = values.reduce((a, b) => a + b, 0);
  const summary = `${label}: ${total} over ${values.length} days, ${shortDay(days[0])} to ${shortDay(days[last])}; ${values[last]} today (UTC).`;
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={summary} className="text-muted-foreground/70 shrink-0 overflow-visible">
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={x(last)} cy={y(values[last])} r={2.75} className="fill-foreground stroke-card" strokeWidth={1.5} />
      {/* One hit area per day, wider than the line, for the hover tooltip. */}
      {values.map((v, i) => (
        <rect key={days[i]} x={x(i) - step / 2} y={0} width={Math.max(step, 4)} height={H} fill="transparent">
          <title>{`${shortDay(days[i])}: ${v}`}</title>
        </rect>
      ))}
    </svg>
  );
}

type MeterTone = "good" | "warn" | "bad";

const METER_LOOK: Record<MeterTone, { fill: string; track: string }> = {
  good: { fill: "bg-primary", track: "bg-primary/15" },
  warn: { fill: "bg-standby", track: "bg-standby/20" },
  bad: { fill: "bg-destructive", track: "bg-destructive/15" },
};

/**
 * One storage bar: a title, the amount used in large type, the bar, and the
 * state written out with an icon, so it's never shown by colour alone. The
 * fill is violet while there's room, amber when it's getting close and red
 * past the limit. An optional upright line marks a point on the bar.
 */
function StorageMeter({
  name,
  place,
  used,
  share,
  ofText,
  aside,
  tone,
  status,
  marker,
  note,
}: {
  /** Also the bar's accessible name. */
  name: string;
  /** Where it lives, after the name. */
  place?: string;
  used: number;
  /** How much of the bar to fill, 0 to 1. */
  share: number;
  /** After the amount used: "used of 98 GB". */
  ofText: string;
  /** Right of the amount used: "95 GB free". */
  aside: string;
  tone: MeterTone;
  /** The state in words, with the percentage. */
  status: string;
  marker?: { at: number; label: React.ReactNode };
  /** Bottom right, when there's no marker to explain. */
  note?: React.ReactNode;
}) {
  const look = METER_LOOK[tone];
  const fill = Math.min(1, Math.max(0, share));
  const summary = `${formatBytes(used)} ${ofText}, ${aside}`;
  return (
    <div className="space-y-2.5">
      <p className="text-sm font-medium">
        {name}
        {place && <span className="text-muted-foreground font-normal"> · {place}</span>}
      </p>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <p className="text-sm">
          <span className="font-mono text-2xl font-semibold tracking-tight">{formatBytes(used)}</span>{" "}
          <span className="text-muted-foreground">{ofText}</span>
        </p>
        <p className="text-sm font-medium">{aside}</p>
      </div>
      <div
        role="meter"
        aria-label={name}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(fill * 100)}
        aria-valuetext={summary}
        title={summary}
        className={cn("relative h-3 rounded-full", look.track)}
      >
        {/* At least a sliver, so a nearly empty store still shows something used. */}
        <div
          className={cn("h-full rounded-full", look.fill)}
          style={{ width: `${fill * 100}%`, minWidth: used > 0 ? 6 : 0 }}
        />
        {marker && (
          <div
            aria-hidden
            className="bg-foreground/70 ring-card absolute -inset-y-1 w-0.5 -translate-x-1/2 rounded-full ring-2"
            style={{ left: `${Math.min(1, Math.max(0, marker.at)) * 100}%` }}
          />
        )}
      </div>
      <div className="text-muted-foreground flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs">
        <span className="text-foreground flex items-center gap-1.5 font-medium">
          <ToneIcon tone={tone} />
          {status}
        </span>
        {marker ? (
          <span className="flex items-center gap-1.5">
            <span aria-hidden className="bg-foreground/70 h-3 w-0.5 rounded-full" />
            {marker.label}
          </span>
        ) : (
          note && <span>{note}</span>
        )}
      </div>
    </div>
  );
}

/**
 * How full a disk is. Amber once less than twice the minimum free space is
 * left, red below it. For the media disk (the default) red means new uploads
 * have moved to R2, and an upright line marks where that switch happens; any
 * other disk (`name` given, `media={false}`) just reports how full it is.
 */
export function DiskMeter({
  freeBytes,
  totalBytes,
  minFreeBytes,
  name = "Server disk",
  place = "files.trycue.space",
  media = true,
}: {
  freeBytes: number;
  totalBytes: number;
  minFreeBytes: number;
  name?: string;
  place?: string;
  /** False for a disk that doesn't hold uploads: no R2 switch-over line or wording. */
  media?: boolean;
}) {
  const used = Math.max(0, totalBytes - freeBytes);
  const share = totalBytes > 0 ? used / totalBytes : 0;
  const tone: MeterTone = freeBytes < minFreeBytes ? "bad" : freeBytes < minFreeBytes * 2 ? "warn" : "good";
  const status = {
    good: "Plenty of room",
    warn: "Getting full",
    bad: media ? "Nearly full: new uploads go to R2" : `Nearly full: under ${formatBytes(minFreeBytes)} free`,
  }[tone];
  return (
    <StorageMeter
      name={name}
      place={place}
      used={used}
      share={share}
      ofText={`used of ${formatBytes(totalBytes)}`}
      aside={`${formatBytes(freeBytes)} free`}
      tone={tone}
      status={`${status} · ${Math.round(Math.min(1, share) * 100)}% full`}
      marker={
        media
          ? {
              // Where free space drops below the margin, as a share of the bar.
              at: totalBytes > 0 ? (totalBytes - minFreeBytes) / totalBytes : 1,
              label: `Uploads switch to R2 past this line (${formatBytes(minFreeBytes)} left)`,
            }
          : undefined
      }
    />
  );
}

/**
 * How much of Cloudflare's free R2 storage Cue's bucket takes. R2 never fills
 * up, it bills past the free tier, so the bar's end is the free limit: amber
 * from 80% of it, red once over.
 */
export function R2Meter({
  bucket,
  bytes,
  files,
  freeTierBytes,
}: {
  bucket: string;
  bytes: number;
  files: number;
  freeTierBytes: number;
}) {
  const share = freeTierBytes > 0 ? bytes / freeTierBytes : 1;
  const tone: MeterTone = share >= 1 ? "bad" : share >= 0.8 ? "warn" : "good";
  const limit = formatBytes(freeTierBytes);
  const status = {
    good: "Inside the free tier",
    warn: `Close to the free ${limit}`,
    bad: `Over the free ${limit}: Cloudflare bills the extra`,
  }[tone];
  return (
    <StorageMeter
      name="Cloudflare R2"
      place={`${bucket} bucket`}
      used={bytes}
      share={share}
      ofText={`used of the free ${limit}`}
      aside={bytes > freeTierBytes ? `${formatBytes(bytes - freeTierBytes)} over` : `${formatBytes(freeTierBytes - bytes)} free left`}
      tone={tone}
      status={`${status} · ${Math.round(share * 100)}% of the free tier`}
      note={`${files.toLocaleString("en-IN")} file${files === 1 ? "" : "s"} in the bucket`}
    />
  );
}

export function ToneIcon({ tone, className }: { tone: "good" | "warn" | "bad" | "idle"; className?: string }) {
  if (tone === "good") return <CheckCircle2 className={cn("text-live size-3.5 shrink-0", className)} aria-hidden />;
  if (tone === "warn") return <AlertTriangle className={cn("text-standby-ink size-3.5 shrink-0", className)} aria-hidden />;
  if (tone === "bad") return <OctagonX className={cn("text-destructive size-3.5 shrink-0", className)} aria-hidden />;
  return <CircleDashed className={cn("text-muted-foreground size-3.5 shrink-0", className)} aria-hidden />;
}

/** A small status chip: icon + label, never colour alone. */
export function Pill({
  tone = "idle",
  children,
  className,
}: {
  tone?: "good" | "warn" | "bad" | "idle";
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "bg-card inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[0.6875rem] font-medium whitespace-nowrap shadow-[0_0_0_1px_var(--border)]",
        tone === "good" && "text-live-ink",
        tone === "warn" && "text-standby-ink",
        tone === "bad" && "text-destructive",
        tone === "idle" && "text-muted-foreground",
        className,
      )}
    >
      <ToneIcon tone={tone} className="size-3" />
      {children}
    </span>
  );
}

export function Mono({ children, className }: { children: React.ReactNode; className?: string }) {
  return <span className={cn("font-mono text-xs", className)}>{children}</span>;
}

/** An exact time in the viewer's own time zone (from the app's tz cookie). */
export async function When({ date, pattern = "d MMM yyyy, HH:mm" }: { date: Date; pattern?: string }) {
  const tz = await getTimeZone();
  return (
    <time dateTime={date.toISOString()} title={tz} className="whitespace-nowrap">
      {format(date, pattern, { in: zoned(tz) })}
    </time>
  );
}

/** Relative time, with the exact timestamp on hover. */
export function Ago({ date, empty = "Never" }: { date: Date | string | null | undefined; empty?: string }) {
  if (!date) return <span className="text-muted-foreground">{empty}</span>;
  const d = new Date(date);
  return (
    <time dateTime={d.toISOString()} title={d.toUTCString()} className="whitespace-nowrap">
      {formatDistanceToNowStrict(d, { addSuffix: true })}
    </time>
  );
}

/** Horizontally scrollable table, so wide data never breaks a phone layout. */
export function Table({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className="overflow-x-auto">
      <table className={cn("w-full min-w-[640px] border-collapse text-sm", className)}>{children}</table>
    </div>
  );
}

export function Th({ children, className }: { children?: React.ReactNode; className?: string }) {
  return (
    <th
      scope="col"
      className={cn(
        "text-muted-foreground border-b px-4 py-2.5 text-left text-[0.6875rem] font-medium tracking-wider whitespace-nowrap uppercase first:pl-4 sm:first:pl-5",
        className,
      )}
    >
      {children}
    </th>
  );
}

export function Td({ children, className }: { children?: React.ReactNode; className?: string }) {
  return <td className={cn("border-b px-4 py-3 align-top first:pl-4 sm:first:pl-5", className)}>{children}</td>;
}

export function Empty({ children, clearHref }: { children: React.ReactNode; clearHref?: string }) {
  return (
    <div className="text-muted-foreground px-4 py-10 text-center text-sm">
      <p>{children}</p>
      {clearHref && (
        <Link href={clearHref} className="text-foreground mt-2 inline-block underline underline-offset-4">
          Clear search and filters
        </Link>
      )}
    </div>
  );
}

/** A column header that sorts the list by that column (kept in the URL). */
export function SortTh({
  children,
  href,
  active,
  dir = "desc",
  className,
}: {
  children: React.ReactNode;
  href: string;
  active: boolean;
  dir?: "asc" | "desc";
  className?: string;
}) {
  const Arrow = dir === "asc" ? ArrowUp : ArrowDown;
  return (
    <Th className={className}>
      <Link
        href={href}
        aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : undefined}
        className={cn("hover:text-foreground inline-flex items-center gap-1", active && "text-foreground")}
      >
        {children}
        {active && <Arrow className="size-3" aria-hidden />}
      </Link>
    </Th>
  );
}

/**
 * One admin action in plain words: what happened, to which workspace, by
 * whom and when, with the raw action key for searching.
 */
export function AuditLine({
  entry,
  showWorkspace = true,
}: {
  entry: {
    id: string;
    action: string;
    reason: string | null;
    details: Prisma.JsonValue | null;
    actorEmail: string;
    createdAt: Date;
    workspaceId: string | null;
    workspaceName?: string | null;
  };
  showWorkspace?: boolean;
}) {
  const { title, detail } = describeAudit(entry);
  return (
    <li className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 px-4 py-3 text-sm sm:px-5">
      <div className="min-w-0 space-y-0.5">
        <div>
          <span className="font-medium">{title}</span>
          {showWorkspace && entry.workspaceId && (
            <span className="text-muted-foreground">
              {" "}
              ·{" "}
              {entry.workspaceName ? (
                <Link href={`/admin/workspaces/${entry.workspaceId}`} className="hover:text-foreground underline-offset-4 hover:underline">
                  {entry.workspaceName}
                </Link>
              ) : (
                "deleted workspace"
              )}
            </span>
          )}
        </div>
        {(detail || entry.reason) && (
          <div className="text-muted-foreground text-xs break-words">
            {detail}
            {detail && entry.reason && " · "}
            {entry.reason && <>Reason: {entry.reason}</>}
          </div>
        )}
      </div>
      <div className="text-muted-foreground shrink-0 text-right text-xs">
        <div>
          {entry.actorEmail} · <Ago date={entry.createdAt} />
        </div>
        <Mono className="text-[0.6875rem] opacity-70">{entry.action}</Mono>
      </div>
    </li>
  );
}

const TIMELINE_ICON: Record<TimelineKind, React.ComponentType<{ className?: string }>> = {
  admin: ShieldCheck,
  workspace: Building2,
  member: UserPlus,
  client: Users,
  account: Plug,
  key: KeyRound,
  published: Send,
  failed: OctagonX,
};

/** One line of a workspace's activity timeline. */
export function TimelineLine({ event }: { event: TimelineEvent }) {
  const Icon = TIMELINE_ICON[event.kind];
  const { title, detail } = event.audit ? describeAudit(event.audit) : { title: event.title, detail: event.detail ?? null };
  const reason = event.audit?.reason;
  return (
    <li className="flex gap-3 px-4 py-3 text-sm sm:px-5">
      <span
        className={cn(
          "bg-muted/60 mt-0.5 grid size-7 shrink-0 place-items-center rounded-full",
          event.kind === "failed" ? "text-destructive" : event.kind === "admin" ? "text-foreground" : "text-muted-foreground",
        )}
        aria-hidden
      >
        <Icon className="size-3.5" />
      </span>
      <div className="flex min-w-0 flex-1 flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <div className="min-w-0 space-y-0.5">
          <div className="break-words">
            <span className="font-medium">{title}</span>
            {event.kind === "admin" && <span className="text-muted-foreground"> · Cue admin</span>}
          </div>
          {(detail || reason) && (
            <div className="text-muted-foreground text-xs break-words">
              {detail}
              {detail && reason && " · "}
              {reason && <>Reason: {reason}</>}
            </div>
          )}
        </div>
        <div className="text-muted-foreground shrink-0 text-right text-xs">
          <div>
            {event.by && <>{event.by} · </>}
            <Ago date={event.at} />
          </div>
          {event.audit && <Mono className="text-[0.6875rem] opacity-70">{event.audit.action}</Mono>}
        </div>
      </div>
    </li>
  );
}

/** A heartbeat's JSON summary as words: {"processed":4,"failed":1} -> "4 processed · 1 failed". */
export function summaryWords(summary: Prisma.JsonValue | null | undefined): string {
  if (!summary || typeof summary !== "object" || Array.isArray(summary)) return "-";
  const parts = Object.entries(summary)
    // Lists of texts come last, or the counts after them are hard to find.
    .sort(([, a], [, b]) => Number(Array.isArray(a)) - Number(Array.isArray(b)))
    .flatMap(([k, v]) => {
      const words = k.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase();
      if (Array.isArray(v)) {
        return v.length && v.every((item) => typeof item === "string") ? `${words}: ${v.join(" · ")}` : [];
      }
      if (typeof v !== "number" && typeof v !== "boolean" && typeof v !== "string") return [];
      return typeof v === "boolean" ? (v ? words : `not ${words}`) : `${v} ${words}`;
    });
  return parts.length ? parts.join(" · ") : "-";
}

/** GET search form: the query lives in the URL, so results are linkable. */
export function SearchForm({
  placeholder,
  q,
  hidden,
}: {
  placeholder: string;
  q?: string;
  hidden?: Record<string, string | undefined>;
}) {
  return (
    <form role="search" className="relative w-full sm:w-80">
      <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" aria-hidden />
      <input
        type="search"
        name="q"
        defaultValue={q}
        placeholder={placeholder}
        aria-label={placeholder}
        className="border-input bg-card focus-visible:border-ring focus-visible:ring-ring/15 h-9 w-full rounded-lg border pr-3 pl-9 text-sm outline-none focus-visible:ring-4"
      />
      {Object.entries(hidden ?? {}).map(([k, v]) => (v ? <input key={k} type="hidden" name={k} value={v} /> : null))}
    </form>
  );
}

/** Filter chips that are plain links. */
export function FilterTabs({
  items,
  active,
  label = "Filter",
}: {
  items: { key: string; label: string; href: string; count?: number }[];
  active: string;
  /** Names the group for screen readers when a page has more than one. */
  label?: string;
}) {
  return (
    <nav aria-label={label} className="flex flex-wrap gap-1.5">
      {items.map((i) => (
        <Link
          key={i.key}
          href={i.href}
          aria-current={i.key === active ? "page" : undefined}
          className={cn(
            "inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-[0.8125rem] transition-colors",
            i.key === active
              ? "bg-foreground text-background border-foreground"
              : "bg-card text-muted-foreground hover:text-foreground",
          )}
        >
          {i.label}
          {i.count !== undefined && <span className="font-mono text-[0.6875rem] tabular-nums opacity-70">{i.count}</span>}
        </Link>
      ))}
    </nav>
  );
}

export function Pager({
  page,
  total,
  href,
}: {
  page: number;
  total: number;
  href: (page: number) => string;
}) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (total === 0) return null;
  const from = Math.min(total, (page - 1) * PAGE_SIZE + 1);
  const to = Math.min(total, page * PAGE_SIZE);
  return (
    <nav aria-label="Pages" className="flex items-center justify-between gap-3 px-4 py-3 text-sm sm:px-5">
      <span className="text-muted-foreground tabular-nums">
        {page > pages ? `Page ${page} is past the end` : `${from}–${to} of ${total}`}
      </span>
      <span className="flex gap-2">
        {page > 1 && (
          <Link className="bg-card hover:bg-accent rounded-lg border px-3 py-1.5" href={href(page - 1)}>
            Previous
          </Link>
        )}
        {page < pages && (
          <Link className="bg-card hover:bg-accent rounded-lg border px-3 py-1.5" href={href(page + 1)}>
            Next
          </Link>
        )}
      </span>
    </nav>
  );
}

/** Builds an admin URL from a path and query params, skipping empty ones. */
export function qs(path: string, params: Record<string, string | number | undefined | null>) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  const s = sp.toString();
  return s ? `${path}?${s}` : path;
}

export function truncate(text: string, n = 90) {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

export const ACCOUNT_HEALTH: Record<AccountHealth, { tone: "good" | "warn" | "bad" | "idle"; label: string }> = {
  ok: { tone: "good", label: "Connected" },
  renews: { tone: "good", label: "Auto-renews" },
  expiring: { tone: "warn", label: "Expires soon" },
  expired: { tone: "bad", label: "Expired" },
  reconnect: { tone: "bad", label: "Needs reconnect" },
  unknown: { tone: "idle", label: "No expiry info" },
};
