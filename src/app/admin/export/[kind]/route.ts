import type { NextRequest } from "next/server";
import type { Plan } from "@prisma/client";
import { audit, getPlatformAdminEmail } from "@/lib/admin-guard";
import { apiErrorResponse } from "@/lib/api";
import { listAudit, listUsers, listWorkspaces, WORKSPACE_SORTS, type WorkspaceSort } from "@/lib/admin-data";
import { AUDIT_GROUPS, describeAudit, type AuditGroup } from "@/lib/admin-audit";
import { PLAN_ORDER, PLANS } from "@/lib/plans";
import { isSubscriptionGroup, listSubscriptions, subscriptionStatus } from "@/lib/admin-billing";

// CSV downloads of the admin lists, with the same filters as the page they're
// on. Platform admins only (everyone else gets a plain 404), and each export
// is recorded in the audit log, since it takes personal data off the platform.

export const dynamic = "force-dynamic";

type Row = (string | number | boolean | Date | null | undefined)[];

/** One CSV cell. Text that a spreadsheet would run as a formula is defused. */
function cell(v: Row[number]): string {
  if (v === null || v === undefined) return "";
  let s = v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
}

function csv(header: string[], rows: Row[]): string {
  // A BOM so Excel opens UTF-8 (names, emoji) correctly.
  return "﻿" + [header, ...rows].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

export async function GET(req: NextRequest, ctx: RouteContext<"/admin/export/[kind]">) {
  let actor: string | null;
  try {
    actor = await getPlatformAdminEmail();
  } catch (e) {
    return apiErrorResponse(e);
  }
  if (!actor) return new Response("Not found", { status: 404 });
  const { kind } = await ctx.params;
  const sp = req.nextUrl.searchParams;
  const q = sp.get("q") ?? undefined;
  let body: string;
  let rows: number;

  if (kind === "workspaces") {
    const status = sp.get("status");
    const plan = sp.get("plan");
    const sort = sp.get("sort");
    const data = await listWorkspaces({
      q,
      status: status === "active" || status === "suspended" || status === "deleting" ? status : undefined,
      plan: (PLAN_ORDER as string[]).includes(plan ?? "") ? (plan as Plan) : undefined,
      sort: (WORKSPACE_SORTS as readonly string[]).includes(sort ?? "") ? (sort as WorkspaceSort) : undefined,
      all: true,
    });
    rows = data.rows.length;
    body = csv(
      ["id", "name", "plan", "suspended", "delete_at", "owner_email", "members", "clients", "posts_this_month", "storage", "last_active", "created"],
      data.rows.map((w) => [
        w.id,
        w.name,
        PLANS[w.plan].label,
        w.suspended,
        w.deleteAt,
        w.owner,
        w.members,
        w.clients,
        w.postsThisMonth,
        w.storage ? `Own ${w.storage}` : "Cue",
        w.lastSeenAt,
        w.createdAt,
      ]),
    );
  } else if (kind === "users") {
    const data = await listUsers({ q, status: sp.get("status") === "banned" ? "banned" : undefined, all: true });
    rows = data.rows.length;
    body = csv(
      ["id", "email", "name", "role", "workspace_id", "workspace", "plan", "workspaces", "posts", "banned", "ban_reason", "last_active", "joined"],
      data.rows.map((u) => [
        u.id,
        u.email,
        u.name,
        u.role === "ADMIN" ? "Admin" : "Manager",
        u.workspace.id,
        u.workspace.name,
        PLANS[u.workspace.plan].label,
        u._count.memberships,
        u._count.posts,
        !!u.bannedAt,
        u.bannedReason,
        u.lastSeenAt,
        u.createdAt,
      ]),
    );
  } else if (kind === "audit") {
    const group = AUDIT_GROUPS.find((g) => g.key === sp.get("group"))?.key as AuditGroup | undefined;
    const data = await listAudit({ q, group, actor: sp.get("actor")?.toLowerCase() || undefined, all: true });
    rows = data.rows.length;
    body = csv(
      ["time_utc", "admin", "what_happened", "detail", "action", "workspace_id", "workspace", "target_type", "target_id", "reason", "details_json"],
      data.rows.map((a) => {
        const { title, detail } = describeAudit(a);
        return [
          a.createdAt,
          a.actorEmail,
          title,
          detail,
          a.action,
          a.workspaceId,
          a.workspaceName ?? (a.workspaceId ? "(deleted)" : ""),
          a.targetType,
          a.targetId,
          a.reason,
          a.details ? JSON.stringify(a.details) : "",
        ];
      }),
    );
  } else if (kind === "subscriptions") {
    const tab = sp.get("tab");
    const data = await listSubscriptions({ group: isSubscriptionGroup(tab) ? tab : "all", q, all: true });
    rows = data.rows.length;
    // Rupees with paise, so the monthly value of a yearly plan sums exactly.
    const inr = (paise: number | null) => (paise === null ? null : (paise / 100).toFixed(2));
    body = csv(
      [
        "id",
        "workspace_id",
        "workspace",
        "plan",
        "period",
        "amount_per_cycle_inr",
        "monthly_value_inr",
        "status",
        "status_words",
        "auto_renew",
        "current_start",
        "current_end",
        "created_by",
        "created",
        "razorpay_subscription_id",
        "razorpay_plan_id",
      ],
      data.rows.map((s) => [
        s.id,
        s.workspace.id,
        s.workspace.name,
        PLANS[s.plan].label,
        s.period,
        inr(s.cyclePaise),
        inr(s.monthlyPaise),
        s.status,
        subscriptionStatus(s.status).label,
        !s.cancelAtPeriodEnd,
        s.currentStart,
        s.currentEnd,
        s.createdByEmail,
        s.createdAt,
        s.razorpaySubscriptionId,
        s.razorpayPlanId,
      ]),
    );
  } else {
    return new Response("Not found", { status: 404 });
  }

  await audit({
    actor,
    action: `export.${kind}`,
    targetType: "platform",
    details: { rows, filters: Object.fromEntries(sp.entries()) },
  });
  const date = new Date().toISOString().slice(0, 10);
  return new Response(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="cue-${kind}-${date}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
