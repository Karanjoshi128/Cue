import type { Plan, Workspace } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { cueMediaBases } from "@/lib/storage";
import { automationsEnabled } from "@/lib/automations/config";
import { replyDeskEnabled } from "@/lib/reply-desk/config";
import { OWN_STORAGE_ENABLED } from "@/lib/own-storage";

// Plans, limits and per-workspace feature switches. The plan (tier) belongs to
// the workspace, the account that pays, so everyone in a workspace shares it.
// The platform admin panel assigns a plan and switches features off;
// everything else in the app asks this module whether something is allowed.
//
// Customers are on one of three tiers: Free, Pro or Agency. A new workspace
// starts on SIGNUP_PLAN. UNLIMITED is internal: never a default and never
// offered to customers, only assigned by a platform admin (Cue's own or
// comped workspaces). Workspaces that existed before tiers moved to Pro
// (prisma/manual/2026-11-27-plan-tiers.sql).

const GB = 1024 * 1024 * 1024;

export interface PlanLimits {
  clients: number | null;
  members: number | null;
  postsPerMonth: number | null;
  apiKeys: number | null;
  /** Media stored in Cue's own bucket. A workspace's own bucket is uncapped. */
  storageBytes: number | null;
}

export type LimitKey = keyof PlanLimits;

export interface PlanInfo {
  label: string;
  limits: PlanLimits;
  /** Assigned by a platform admin only; not one of the customer tiers. */
  internal?: true;
}

export const PLANS: Record<Plan, PlanInfo> = {
  FREE: {
    label: "Free",
    limits: { clients: 2, members: 2, postsPerMonth: 30, apiKeys: 1, storageBytes: 1 * GB },
  },
  PRO: {
    label: "Pro",
    limits: { clients: 10, members: 5, postsPerMonth: 300, apiKeys: 5, storageBytes: 20 * GB },
  },
  AGENCY: {
    label: "Agency",
    limits: { clients: 50, members: 25, postsPerMonth: 2000, apiKeys: 20, storageBytes: 100 * GB },
  },
  UNLIMITED: {
    label: "Unlimited",
    limits: { clients: null, members: null, postsPerMonth: null, apiKeys: null, storageBytes: null },
    internal: true,
  },
};

export const PLAN_ORDER: Plan[] = ["FREE", "PRO", "AGENCY", "UNLIMITED"];

/** The tiers customers can be on. */
export const CUSTOMER_PLANS = PLAN_ORDER.filter((p) => !PLANS[p].internal);

/**
 * The plan every new workspace starts on. Set explicitly when a workspace is
 * created, not left to the column default, so the rule lives in one place.
 */
export const SIGNUP_PLAN: Plan = "FREE";

export const LIMIT_LABELS: Record<LimitKey, string> = {
  clients: "Clients",
  members: "Team members",
  postsPerMonth: "Posts this month",
  apiKeys: "Active API keys",
  storageBytes: "Storage on Cue",
};

/** Features an admin can switch off per workspace. All are on by default. */
export const FEATURES = {
  api: {
    label: "API access",
    description: "API keys, the /api/v1 endpoints and the Claude and ChatGPT connector.",
  },
  custom_storage: {
    label: "Own storage",
    description: "Connecting the workspace's own R2 or S3 bucket.",
  },
  linkedin: {
    label: "LinkedIn",
    description: "Connecting LinkedIn accounts.",
  },
  instagram: {
    label: "Instagram",
    description: "Connecting Instagram accounts.",
  },
  youtube: {
    label: "YouTube",
    description: "Connecting YouTube channels.",
  },
  ig_automations: {
    label: "Instagram automations",
    description: "Replying to comments and sending DMs when a comment matches a keyword.",
  },
  reply_desk: {
    label: "Reply Desk",
    description: "One inbox of comments across Instagram and YouTube, with replies from Cue.",
  },
  bio_pages: {
    label: "Link-in-bio pages",
    description: "A public page per client at trycue.space/b/<name>, with click counts.",
  },
  ai: {
    label: "AI helpers",
    description: "Writing DM variations and reply drafts, sorting comments, holding abuse.",
  },
} as const;

export type FeatureKey = keyof typeof FEATURES;

export const FEATURE_KEYS = Object.keys(FEATURES) as FeatureKey[];

/** The switches an admin is shown: Own storage only while it's offered at all. */
export const ADMIN_FEATURE_KEYS = FEATURE_KEYS.filter((k) => OWN_STORAGE_ENABLED || k !== "custom_storage");

export function isFeatureKey(v: string): v is FeatureKey {
  return v in FEATURES;
}

export function hasFeature(
  workspace: Pick<Workspace, "disabledFeatures">,
  feature: FeatureKey,
): boolean {
  // Off for everyone, whatever the workspace's switch says (own-storage.ts).
  if (feature === "custom_storage" && !OWN_STORAGE_ENABLED) return false;
  return !workspace.disabledFeatures.includes(feature);
}

/** Off by default. Only a platform admin can enable these for a workspace. */
export const OPT_IN_FEATURES = {
  bulk_approve: {
    label: "Approve all",
    description: "A button in the Queue that shows every scheduled post waiting for approval and approves them together.",
  },
} as const;
export type OptInFeature = keyof typeof OPT_IN_FEATURES;

export function isOptInFeature(v: string): v is OptInFeature {
  return Object.hasOwn(OPT_IN_FEATURES, v);
}

export function optInFeatureOn(workspace: Pick<Workspace, "earlyFeatures">, key: OptInFeature): boolean {
  return workspace.earlyFeatures.includes(key);
}

/**
 * Built, but waiting on Meta or Google to approve the permissions they need.
 * Each is off everywhere until its flag is on (automations/config.ts,
 * reply-desk/config.ts), except in workspaces a platform admin unlocked early
 * (Workspace.earlyFeatures, Admin → Users). Unlocked or launched, a workspace
 * can still have it switched off (disabledFeatures).
 */
export const EARLY_FEATURES = ["ig_automations", "reply_desk"] as const;
export type EarlyFeature = (typeof EARLY_FEATURES)[number];

export function isEarlyFeature(v: string): v is EarlyFeature {
  return (EARLY_FEATURES as readonly string[]).includes(v);
}

/** Launched for everyone: the feature's flag is on. */
export function featureLaunched(feature: EarlyFeature): boolean {
  return feature === "ig_automations" ? automationsEnabled() : replyDeskEnabled();
}

/** Launched, or unlocked early for this workspace. */
export function featureAvailable(
  workspace: Pick<Workspace, "earlyFeatures">,
  feature: EarlyFeature,
): boolean {
  return featureLaunched(feature) || workspace.earlyFeatures.includes(feature);
}

/** Every early feature's availability for one workspace, for the nav. */
export function featuresAvailable(
  workspace: Pick<Workspace, "earlyFeatures"> | null,
): Record<EarlyFeature, boolean> {
  return {
    ig_automations: workspace ? featureAvailable(workspace, "ig_automations") : featureLaunched("ig_automations"),
    reply_desk: workspace ? featureAvailable(workspace, "reply_desk") : featureLaunched("reply_desk"),
  };
}

export async function workspaceFeatureAvailable(
  workspaceId: string,
  feature: EarlyFeature,
): Promise<boolean> {
  if (featureLaunched(feature)) return true;
  const ws = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { earlyFeatures: true },
  });
  return !!ws && featureAvailable(ws, feature);
}

/** Whether any workspace can use it: the background jobs skip their work otherwise. */
export async function featureAvailableAnywhere(feature: EarlyFeature): Promise<boolean> {
  if (featureLaunched(feature)) return true;
  return (await prisma.workspace.count({ where: { earlyFeatures: { has: feature } } })) > 0;
}

/**
 * For the privacy and data-deletion pages, which describe a feature once any
 * workspace can use it. They're static, so a database that can't be reached
 * (a build without one) falls back to the launch flag.
 */
export async function featureInUse(feature: EarlyFeature): Promise<boolean> {
  try {
    return await featureAvailableAnywhere(feature);
  } catch {
    return featureLaunched(feature);
  }
}

/** Looks the workspace up and reports whether a feature is on. */
export async function workspaceHasFeature(
  workspaceId: string,
  feature: FeatureKey,
): Promise<boolean> {
  const ws = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { disabledFeatures: true },
  });
  return !!ws && hasFeature(ws, feature);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes / 1024;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n >= 10 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

function startOfMonthUtc(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export interface WorkspaceUsage {
  clients: number;
  members: number;
  postsPerMonth: number;
  apiKeys: number;
  storageBytes: number;
  /** All-time API requests across the workspace's keys (not a limit). */
  apiCalls: number;
}

const USAGE: Record<LimitKey, (workspaceId: string) => Promise<number>> = {
  clients: (workspaceId) => prisma.client.count({ where: { workspaceId } }),
  members: (workspaceId) => prisma.membership.count({ where: { workspaceId } }),
  postsPerMonth: (workspaceId) =>
    prisma.post.count({
      where: { client: { workspaceId }, createdAt: { gte: startOfMonthUtc() } },
    }),
  apiKeys: (workspaceId) =>
    prisma.apiKey.count({ where: { workspaceId, revokedAt: null } }),
  // Only what's in Cue's own bucket. Summed as bigint: an Int sum would
  // overflow once a workspace passes about 2 GB.
  storageBytes: async (workspaceId) => {
    const patterns = cueMediaBases().map((b) => `${b}/%`);
    if (!patterns.length) return 0;
    const [row] = await prisma.$queryRaw<{ total: bigint }[]>`
      SELECT COALESCE(SUM(m."sizeBytes"), 0)::bigint AS total
      FROM "MediaAsset" m
      JOIN "Post" p ON p.id = m."postId"
      JOIN "Client" c ON c.id = p."clientId"
      WHERE c."workspaceId" = ${workspaceId} AND m.url LIKE ANY(${patterns})
        AND m."removedAt" IS NULL`; // deleted videos no longer take up space
    return Number(row?.total ?? 0);
  },
};

export async function getWorkspaceUsage(workspaceId: string): Promise<WorkspaceUsage> {
  const [clients, members, postsPerMonth, apiKeys, storageBytes, calls] = await Promise.all([
    USAGE.clients(workspaceId),
    USAGE.members(workspaceId),
    USAGE.postsPerMonth(workspaceId),
    USAGE.apiKeys(workspaceId),
    USAGE.storageBytes(workspaceId),
    prisma.apiKey.aggregate({ _sum: { useCount: true }, where: { workspaceId } }),
  ]);
  return {
    clients,
    members,
    postsPerMonth,
    apiKeys,
    storageBytes,
    apiCalls: calls._sum.useCount ?? 0,
  };
}

export interface LimitOverage {
  key: LimitKey;
  used: number;
  limit: number;
}

/**
 * The limits a plan sets that current usage is already past: what a
 * downgrade would leave over. Nothing is removed; adding more is refused.
 */
export function overLimits(plan: Plan, usage: Record<LimitKey, number>): LimitOverage[] {
  const limits = PLANS[plan].limits;
  return (Object.keys(limits) as LimitKey[]).flatMap((key) => {
    const limit = limits[key];
    return limit !== null && usage[key] > limit ? [{ key, used: usage[key], limit }] : [];
  });
}

const LIMIT_NOUNS: Record<LimitKey, (n: number) => string> = {
  clients: (n) => `${n} client${n === 1 ? "" : "s"}`,
  members: (n) => `${n} team member${n === 1 ? "" : "s"}`,
  postsPerMonth: (n) => `${n} posts a month`,
  apiKeys: (n) => `${n} active API key${n === 1 ? "" : "s"}`,
  storageBytes: (n) => `${formatBytes(n)} of storage on Cue`,
};

/**
 * Null when the workspace can add `adding` more of something, otherwise the
 * message to show. `adding` is a count, or bytes for storage.
 */
export async function limitProblem(
  workspaceId: string,
  key: LimitKey,
  adding = 1,
): Promise<string | null> {
  const ws = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { plan: true },
  });
  if (!ws) return "Workspace not found.";
  const plan = PLANS[ws.plan];
  const limit = plan.limits[key];
  if (limit === null) return null;
  if ((await USAGE[key](workspaceId)) + adding <= limit) return null;
  return `Your ${plan.label} plan includes ${LIMIT_NOUNS[key](limit)}, and this would go over it. Contact Cue support to raise the limit.`;
}
