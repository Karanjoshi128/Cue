import { isIP } from "node:net";
import { Plan } from "@prisma/client";
import { z } from "zod";
import * as actions from "@/lib/admin-actions";
import { AUDIT_GROUPS, describeAudit } from "@/lib/admin-audit";
import { getBillingPage, isSubscriptionGroup, listSubscriptions, SUBSCRIPTION_GROUPS, subscriptionStatus } from "@/lib/admin-billing";
import * as data from "@/lib/admin-data";
import { FRESH_SIGN_IN_MINUTES, signedInRecently } from "@/lib/admin-guard";
import { getSystemPage } from "@/lib/admin-health";
import { currentSubscription } from "@/lib/billing";
import { EARLY_FEATURES, FEATURE_KEYS, PLANS } from "@/lib/plans";
import { MAX_MONTHLY_PRICE } from "@/lib/pricing";
import { getAnalytics, getLiveVisits, getSiteVisit, rangeKeyOf, RANGES } from "@/lib/site-analytics/reports";
import { authenticate, listSessions, logout, reverifyAuth, signOutOthers, startAuth, verifyAuth, type MobileSession } from "./auth";
import { deleteDevice, registerDevice, testDevice, updateDevice } from "./devices";
import { errorResponse, json, MobileError, notFound, readJson, unauthorized } from "./http";
import { mobileAdminPrincipal } from "./principal";

type Context = { request: Request; query: URLSearchParams; id: string; session: MobileSession };
type Method = "GET" | "POST" | "PATCH" | "DELETE";
type Route = {
  method: Method;
  path: string;
  handler: (ctx: Context) => Promise<unknown>;
  sudo?: boolean;
  badInputStatus?: 400;
};

const idField = z.string().min(1).max(100);
const q = z.string().trim().max(160).optional();
const page = z.coerce.number().int().min(1).max(100_000).optional();
const reason = z.string().trim().max(500).optional();
const requiredReason = z.string().trim().min(3, "Add a short reason for the audit log.").max(500);
const optionalReasonBody = z.object({ reason });
const requiredReasonBody = z.object({ reason: requiredReason });

function get<T>(path: string, schema: z.ZodType<T>, handler: (input: T) => Promise<unknown>, badInputStatus?: 400): Route {
  return {
    method: "GET",
    path,
    badInputStatus,
    handler: ({ query }) => handler(schema.parse(Object.fromEntries(query))),
  };
}

const group = z.custom<(typeof SUBSCRIPTION_GROUPS)[number]["key"]>(
  (value) => typeof value === "string" && isSubscriptionGroup(value), "Unknown subscription group.",
).default("all");
const range = z.enum(Object.keys(RANGES) as [keyof typeof RANGES, ...(keyof typeof RANGES)[]])
  .optional().transform(rangeKeyOf);

function withStatus<S extends { status: string }>(row: S) {
  return { ...row, statusDisplay: subscriptionStatus(row.status) };
}

/** Referrer hosts and UTM tags can contain values supplied by a visitor. */
function attributionLabel<T extends string | null>(value: T): T | "Redacted" {
  if (!value) return value;
  const decoded = value.replaceAll(/%([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  const ipParts = decoded.match(/[\da-f:.]+/gi) ?? [];
  const hasIp = ipParts.some((part) => isIP(part) || part.split(":").some((piece) => isIP(piece)));
  const hasAgent = /\b(?:mozilla|applewebkit|chrome|crios|firefox|safari|curl|wget|okhttp|dalvik|python-requests)\/\d/i.test(decoded);
  return hasIp || hasAgent ? "Redacted" : value;
}

function withAttribution<S extends { source: string; medium: string }>(row: S) {
  return { ...row, source: attributionLabel(row.source), medium: attributionLabel(row.medium) };
}

function write<T>(
  path: string,
  schema: z.ZodType<T>,
  handler: (id: string, input: T) => Promise<actions.AdminResult>,
  options: { method?: "POST" | "PATCH" | "DELETE"; sudo?: boolean } = {},
): Route {
  return {
    method: options.method ?? "POST",
    path,
    sudo: options.sudo,
    handler: async ({ request, id }) => {
      const result = await handler(id, schema.parse(await readJson(request)));
      if (!result.ok) throw new MobileError(422, "action_refused", result.error);
      return result;
    },
  };
}

const monthlyPrice = z.number().int().min(1).max(MAX_MONTHLY_PRICE);
const routes: Route[] = [
  { method: "POST", path: "auth/logout", handler: ({ session }) => logout(session) },
  { method: "POST", path: "auth/reverify", handler: ({ request, session }) => reverifyAuth(request, session) },
  { method: "GET", path: "me", handler: async ({ session }) => ({ ...session, recent: await signedInRecently() }) },
  { method: "GET", path: "account/sessions", handler: ({ session }) => listSessions(session) },
  { method: "POST", path: "account/sign-out-others", handler: ({ session }) => signOutOthers(session) },

  { method: "GET", path: "dashboard", handler: data.getAdminOverview },
  get("search", z.object({ q }), async (input) => ({ results: await actions.adminSearch(input.q ?? "") })),
  get("workspaces", z.object({
    q, page, status: z.enum(["active", "suspended", "deleting"]).optional(),
    plan: z.enum(Plan).optional(), sort: z.enum(data.WORKSPACE_SORTS).optional(),
  }), data.listWorkspaces),
  {
    method: "GET", path: "workspaces/:id", handler: async ({ id }) => {
      const [detail, subscription] = await Promise.all([data.getWorkspaceDetail(id), currentSubscription(id)]);
      return { ...detail, limits: PLANS[detail.plan].limits, subscription };
    },
  },
  write("workspaces/:id/plan", z.object({ plan: z.enum(Plan), reason }),
    (id, input) => actions.setWorkspacePlan(id, input.plan, input.reason)),
  write("workspaces/:id/suspend", requiredReasonBody, (id, input) => actions.suspendWorkspace(id, input.reason)),
  write("workspaces/:id/unsuspend", optionalReasonBody, (id, input) => actions.unsuspendWorkspace(id, input.reason)),
  write("workspaces/:id/notes", z.object({ text: z.string().trim().min(2).max(2000) }),
    (id, input) => actions.addWorkspaceNote(id, input.text)),
  write("workspaces/:id/features", z.object({ feature: z.enum(FEATURE_KEYS), enabled: z.boolean(), reason }),
    (id, input) => actions.setWorkspaceFeature(id, input.feature, input.enabled, input.reason)),
  write("workspaces/:id/early-features", z.object({ feature: z.enum(EARLY_FEATURES), unlocked: z.boolean() }),
    (id, input) => actions.setEarlyFeature(id, input.feature, input.unlocked)),
  write("workspaces/:id/schedule-deletion", z.object({ confirmName: z.string().trim().min(1).max(200), reason: requiredReason }),
    (id, input) => actions.scheduleWorkspaceDeletion(id, input.confirmName, input.reason), { sudo: true }),
  write("workspaces/:id/restore", optionalReasonBody, (id, input) => actions.restoreWorkspace(id, input.reason), { sudo: true }),

  get("users", z.object({ q, page, status: z.literal("banned").optional() }), data.listUsers),
  write("users/:id/ban", requiredReasonBody, (id, input) => actions.banUser(id, input.reason)),
  write("users/:id/unban", optionalReasonBody, (id, input) => actions.unbanUser(id, input.reason)),
  write("users/:id/role", z.object({ role: z.enum(["ADMIN", "MANAGER"]), workspaceId: idField.nullish(), reason }),
    (id, input) => actions.setUserRole(id, input.role, input.workspaceId, input.reason)),
  get("accounts", z.object({ q, filter: z.literal("attention").optional() }), data.listAccounts),

  get("posts", z.object({ tab: z.enum(["failed", "stuck", "overdue", "upcoming"]).default("failed"), page }),
    (input) => data.listTargets(input.tab, input.page)),
  write("posts/:id/retry", optionalReasonBody, (id, input) => actions.retryTarget(id, input.reason)),
  write("posts/:id/cancel", requiredReasonBody, (id, input) => actions.cancelTarget(id, input.reason)),
  write("posts/:id/release", optionalReasonBody, (id, input) => actions.releaseStuckTarget(id, input.reason)),
  write("posts/bulk", z.object({ action: z.enum(["retry", "cancel", "release"]), targetIds: z.array(idField).min(1).max(100), reason }),
    (_, input) => actions.bulkTargetAction(input.action, input.targetIds, input.reason)),

  get("api-keys", z.object({ q, page, status: z.enum(["active", "revoked"]).optional() }), data.listApiKeys),
  write("api-keys/:id/revoke", optionalReasonBody, (id, input) => actions.adminRevokeApiKey(id, input.reason)),
  get("audit", z.object({ q, page, group: z.enum(AUDIT_GROUPS.map((g) => g.key)).optional(), actor: q }),
    async (input) => {
      const audit = await data.listAudit(input);
      return { ...audit, rows: audit.rows.map((row) => ({ ...row, ...describeAudit(row) })) };
    }),

  { method: "GET", path: "platform", handler: data.getPlatformPage },
  write("platform/publishing", z.object({ paused: z.boolean(), reason }), (_, input) =>
    actions.setPublishingPaused(input.paused, input.reason)),
  write("platform/announcement", z.object({ text: z.string().trim().min(3).max(280), tone: z.enum(["info", "warning"]) }),
    (_, input) => actions.setAnnouncement(input.text, input.tone)),
  write("platform/announcement", z.object({}), actions.clearAnnouncement, { method: "DELETE" }),
  { method: "GET", path: "pricing", handler: data.getPricingPage },
  write("pricing", z.object({ PRO: monthlyPrice, AGENCY: monthlyPrice }), (_, input) => actions.setPlanPrices(input),
    { method: "PATCH", sudo: true }),

  { method: "GET", path: "billing", handler: async () => {
    const billing = await getBillingPage();
    return { ...billing, atRisk: billing.atRisk.map(withStatus), ending: billing.ending.map(withStatus) };
  } },
  get("billing/subscriptions", z.object({ group, page }), async (input) => {
    const subscriptions = await listSubscriptions(input);
    return { ...subscriptions, groups: SUBSCRIPTION_GROUPS, rows: subscriptions.rows.map(withStatus) };
  }, 400),
  get("analytics", z.object({ range, page }), async (input) => {
    const analytics = await getAnalytics(input);
    return {
      ...analytics,
      sources: analytics.sources.map((row) => ({ ...row, label: attributionLabel(row.label), medium: attributionLabel(row.medium) })),
      campaigns: analytics.campaigns.map((row) => ({ ...withAttribution(row), label: attributionLabel(row.label) })),
      referrers: analytics.referrers.map((row) => ({ ...row, label: attributionLabel(row.label) })),
      recent: { ...analytics.recent, rows: analytics.recent.rows.map(withAttribution) },
    };
  }, 400),
  { method: "GET", path: "analytics/live", handler: async () => ({ visits: (await getLiveVisits()).map(withAttribution) }) },
  { method: "GET", path: "analytics/visits/:id", badInputStatus: 400, handler: async ({ id }) => {
    const visit = await getSiteVisit(id);
    return { ...withAttribution(visit), campaign: attributionLabel(visit.campaign), referrer: attributionLabel(visit.referrer) };
  } },
  { method: "GET", path: "system", handler: getSystemPage },

  { method: "POST", path: "devices", handler: ({ request, session }) => registerDevice(request, session) },
  { method: "PATCH", path: "devices", handler: ({ request, session }) => updateDevice(request, session) },
  { method: "DELETE", path: "devices", handler: ({ request, session }) => deleteDevice(request, session) },
  { method: "POST", path: "devices/test", handler: ({ request, session }) => testDevice(request, session) },
];

const publicRoutes = new Map<string, (request: Request) => Promise<unknown>>([
  ["auth/start", startAuth],
  ["auth/verify", verifyAuth],
]);

function match(path: string, segments: string[]) {
  const parts = path.split("/");
  return parts.length === segments.length && parts.every((part, i) => part === ":id" || part === segments[i]);
}

export async function dispatch(request: Request, segments: string[]) {
  try {
    const path = segments.join("/");
    const publicHandler = segments.length === 2 ? publicRoutes.get(path) : undefined;
    if (publicHandler && request.method === "POST") return json(await publicHandler(request));
    const matches = routes.filter((route) => match(route.path, segments));
    const route = matches.find((route) => route.method === request.method);
    if (!route) {
      if (matches.length || publicHandler) throw new MobileError(405, "method_not_allowed", "Method not allowed.");
      throw notFound();
    }
    const session = await authenticate(request);
    if (!session) throw unauthorized();

    return await mobileAdminPrincipal.run({ email: session.email, verifiedAt: session.verifiedAt }, async () => {
      if (route.sudo && !(await signedInRecently())) {
        throw new MobileError(403, "reverify_required", `Enter a fresh email code. Verification lasts ${FRESH_SIGN_IN_MINUTES} minutes.`);
      }
      const index = route.path.split("/").indexOf(":id");
      try {
        const id = index < 0 ? "" : idField.parse(segments[index]);
        return json(await route.handler({ request, id, session, query: new URL(request.url).searchParams }));
      } catch (error) {
        if (route.badInputStatus && error instanceof z.ZodError) {
          throw new MobileError(route.badInputStatus, "invalid", error.issues[0]?.message ?? "Invalid input.");
        }
        throw error;
      }
    });
  } catch (error) {
    return errorResponse(error);
  }
}
