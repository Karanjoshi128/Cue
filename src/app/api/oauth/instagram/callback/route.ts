import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { answerCallback, connectingUser, PLATFORM_TIMEOUT_MS, readOAuthState, returnPage } from "@/lib/oauth-guard";
import { encrypt } from "@/lib/crypto";
import { hasAutomationScopes, instagramScopes } from "@/lib/automations/config";
import { workspaceFeatureAvailable } from "@/lib/plans";
import { subscribeToWebhooks } from "@/lib/automations/instagram-api";
import { publicUrl } from "@/lib/public-url";
import { log } from "@/lib/log";

export const dynamic = "force-dynamic";

/**
 * The token response lists what was granted, as a string or an array. When it
 * doesn't, record what was asked for. Written on reconnect too: publish.ts
 * and the automations read it to tell what an account may do.
 */
function grantedScopes(permissions: unknown, requested: string[]): string {
  if (Array.isArray(permissions)) return permissions.join(",");
  if (typeof permissions === "string" && permissions) return permissions;
  return requested.join(",");
}

export async function GET(req: NextRequest) {
  return answerCallback(req, "instagram", connect);
}

async function connect(req: NextRequest): Promise<NextResponse> {
  const code = req.nextUrl.searchParams.get("code");
  if (!code || !req.nextUrl.searchParams.get("state")) {
    return NextResponse.redirect(publicUrl("/clients?error=instagram_denied", req));
  }

  // Refused unless this browser started the flow (see startOAuthState).
  const state = readOAuthState(req, "instagram");
  if (!state) {
    return NextResponse.redirect(publicUrl("/clients?error=connect_expired", req));
  }
  const { clientId, comments, automations, next } = state;

  // The client is re-checked too: membership can change mid-flow.
  const user = await connectingUser(req, "instagram");
  if (user instanceof NextResponse) return user;
  const owned = await prisma.client.findFirst({
    where: { id: clientId, workspaceId: user.workspaceId },
    select: { id: true },
  });
  if (!owned) {
    return NextResponse.redirect(
      publicUrl("/clients?error=not_your_client", req),
    );
  }

  const redirectUri = `${process.env.APP_URL ?? req.nextUrl.origin}/api/oauth/instagram/callback`;

  // 1. Short-lived token.
  const shortRes = await fetch("https://api.instagram.com/oauth/access_token", {
    method: "POST",
    body: new URLSearchParams({
      client_id: process.env.META_APP_ID ?? "",
      client_secret: process.env.META_APP_SECRET ?? "",
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
      code,
    }),
    signal: AbortSignal.timeout(PLATFORM_TIMEOUT_MS),
  });
  if (!shortRes.ok) {
    return NextResponse.redirect(publicUrl("/clients?error=instagram_token", req));
  }
  const short = (await shortRes.json()) as {
    access_token: string;
    user_id: number;
    permissions?: unknown;
  };
  const scopes = grantedScopes(short.permissions, instagramScopes({ comments, automations }));

  // 2. Exchange for a long-lived token (~60 days).
  const longRes = await fetch(
    `https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=${process.env.META_APP_SECRET}&access_token=${short.access_token}`,
    { signal: AbortSignal.timeout(PLATFORM_TIMEOUT_MS) },
  );
  if (!longRes.ok) {
    return NextResponse.redirect(publicUrl("/clients?error=instagram_token", req));
  }
  const long = (await longRes.json()) as {
    access_token: string;
    expires_in: number;
  };

  // 3. Profile (username + id).
  const meRes = await fetch(
    `https://graph.instagram.com/me?fields=user_id,username&access_token=${long.access_token}`,
    { signal: AbortSignal.timeout(PLATFORM_TIMEOUT_MS) },
  );
  if (!meRes.ok) {
    return NextResponse.redirect(publicUrl("/clients?error=instagram_profile", req));
  }
  const me = (await meRes.json()) as { user_id: string; username: string };

  const account = await prisma.socialAccount.upsert({
    where: {
      clientId_platform_externalId: {
        clientId,
        platform: "INSTAGRAM",
        externalId: String(me.user_id),
      },
    },
    update: {
      accessToken: encrypt(long.access_token),
      refreshToken: encrypt(long.access_token), // IG refreshes the same token
      tokenExpires: new Date(Date.now() + long.expires_in * 1000),
      displayName: `@${me.username}`,
      // A reconnect can add (or drop) comment access, so always record it.
      scopes,
    },
    create: {
      clientId,
      platform: "INSTAGRAM",
      externalId: String(me.user_id),
      displayName: `@${me.username}`,
      accessToken: encrypt(long.access_token),
      refreshToken: encrypt(long.access_token),
      tokenExpires: new Date(Date.now() + long.expires_in * 1000),
      scopes,
    },
    select: { id: true },
  });

  // Automations: ask Meta to send this account's comment and message webhooks.
  // Best effort. Until then (or if it fails) the check every 5 minutes covers it.
  if (hasAutomationScopes(scopes) && (await workspaceFeatureAvailable(user.workspaceId, "ig_automations"))) {
    try {
      await subscribeToWebhooks(long.access_token);
      await prisma.socialAccount.update({
        where: { id: account.id },
        data: { webhooksSubscribedAt: new Date() },
      });
    } catch (err) {
      log.error("instagram", "comment webhook subscription failed", { accountId: account.id, err });
    }
  }

  return NextResponse.redirect(
    publicUrl(`${returnPage(next)}?connected=instagram`, req),
  );
}
