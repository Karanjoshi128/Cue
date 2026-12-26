import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { answerCallback, connectingUser, PLATFORM_TIMEOUT_MS, readOAuthState } from "@/lib/oauth-guard";
import { encrypt } from "@/lib/crypto";
import { publicUrl } from "@/lib/public-url";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  return answerCallback(req, "linkedin", connect);
}

async function connect(req: NextRequest): Promise<NextResponse> {
  const code = req.nextUrl.searchParams.get("code");
  if (!code || !req.nextUrl.searchParams.get("state")) {
    return NextResponse.redirect(publicUrl("/clients?error=linkedin_denied", req));
  }

  // Refused unless this browser started the flow (see startOAuthState).
  const state = readOAuthState(req, "linkedin");
  if (!state) {
    return NextResponse.redirect(publicUrl("/clients?error=connect_expired", req));
  }
  const { clientId } = state;

  // The client is re-checked too: membership can change mid-flow.
  const user = await connectingUser(req, "linkedin");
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

  const redirectUri = `${process.env.APP_URL ?? req.nextUrl.origin}/api/oauth/linkedin/callback`;

  // Exchange code for an access token.
  const tokenRes = await fetch("https://www.linkedin.com/oauth/v2/accessToken", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: process.env.LINKEDIN_CLIENT_ID ?? "",
      client_secret: process.env.LINKEDIN_CLIENT_SECRET ?? "",
    }),
    signal: AbortSignal.timeout(PLATFORM_TIMEOUT_MS),
  });
  if (!tokenRes.ok) {
    return NextResponse.redirect(publicUrl("/clients?error=linkedin_token", req));
  }
  const token = (await tokenRes.json()) as {
    access_token: string;
    expires_in: number;
    refresh_token?: string;
    refresh_token_expires_in?: number;
  };

  // Identify the member (author URN).
  const meRes = await fetch("https://api.linkedin.com/v2/userinfo", {
    headers: { Authorization: `Bearer ${token.access_token}` },
    signal: AbortSignal.timeout(PLATFORM_TIMEOUT_MS),
  });
  if (!meRes.ok) {
    return NextResponse.redirect(publicUrl("/clients?error=linkedin_profile", req));
  }
  const me = (await meRes.json()) as { sub: string; name?: string };
  if (!me.sub) {
    return NextResponse.redirect(publicUrl("/clients?error=linkedin_profile", req));
  }

  await prisma.socialAccount.upsert({
    where: {
      clientId_platform_externalId: {
        clientId,
        platform: "LINKEDIN",
        externalId: `urn:li:person:${me.sub}`,
      },
    },
    update: {
      accessToken: encrypt(token.access_token),
      refreshToken: token.refresh_token ? encrypt(token.refresh_token) : null,
      tokenExpires: new Date(Date.now() + token.expires_in * 1000),
      displayName: me.name ?? "LinkedIn",
    },
    create: {
      clientId,
      platform: "LINKEDIN",
      externalId: `urn:li:person:${me.sub}`,
      displayName: me.name ?? "LinkedIn",
      accessToken: encrypt(token.access_token),
      refreshToken: token.refresh_token ? encrypt(token.refresh_token) : null,
      tokenExpires: new Date(Date.now() + token.expires_in * 1000),
      scopes: "openid profile email w_member_social",
    },
  });

  return NextResponse.redirect(publicUrl("/clients?connected=linkedin", req));
}
