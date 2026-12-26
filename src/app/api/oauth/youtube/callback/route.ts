import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { answerCallback, connectingUser, PLATFORM_TIMEOUT_MS, readOAuthState } from "@/lib/oauth-guard";
import { encrypt } from "@/lib/crypto";
import { publicUrl } from "@/lib/public-url";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  return answerCallback(req, "youtube", connect);
}

async function connect(req: NextRequest): Promise<NextResponse> {
  const code = req.nextUrl.searchParams.get("code");
  if (!code || !req.nextUrl.searchParams.get("state")) {
    return NextResponse.redirect(publicUrl("/clients?error=youtube_denied", req));
  }

  // Refused unless this browser started the flow (see startOAuthState).
  const state = readOAuthState(req, "youtube");
  if (!state) {
    return NextResponse.redirect(publicUrl("/clients?error=connect_expired", req));
  }
  const { clientId, comments } = state;

  // The client is re-checked too: membership can change mid-flow.
  const user = await connectingUser(req, "youtube");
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

  const redirectUri = `${process.env.APP_URL ?? req.nextUrl.origin}/api/oauth/youtube/callback`;

  // Exchange code for tokens.
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: process.env.GOOGLE_CLIENT_ID ?? "",
      client_secret: process.env.GOOGLE_CLIENT_SECRET ?? "",
    }),
    signal: AbortSignal.timeout(PLATFORM_TIMEOUT_MS),
  });
  if (!tokenRes.ok) {
    return NextResponse.redirect(publicUrl("/clients?error=youtube_token", req));
  }
  const token = (await tokenRes.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in: number;
    scope?: string;
  };

  // Google's screen has a tick box per permission, and people can leave one
  // empty. Go by what was granted, not by what was asked for. An answer
  // without a scope means exactly what was asked for (RFC 6749, 5.1).
  const granted = token.scope?.split(" ");
  const has = (name: "youtube.upload" | "youtube.force-ssl") =>
    granted ? granted.includes(`https://www.googleapis.com/auth/${name}`) : name === "youtube.upload" || comments;
  if (!has("youtube.upload")) {
    return NextResponse.redirect(publicUrl("/clients?error=youtube_upload_unticked", req));
  }

  // Identify the Google account (openid/email/profile).
  const meRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
    headers: { Authorization: `Bearer ${token.access_token}` },
    signal: AbortSignal.timeout(PLATFORM_TIMEOUT_MS),
  });
  if (!meRes.ok) {
    return NextResponse.redirect(publicUrl("/clients?error=youtube_profile", req));
  }
  const me = (await meRes.json()) as {
    sub: string;
    email?: string;
    name?: string;
  };
  if (!me.sub) {
    return NextResponse.redirect(publicUrl("/clients?error=youtube_profile", req));
  }

  const displayName = me.name ?? me.email ?? "YouTube";
  const tokenExpires = new Date(Date.now() + token.expires_in * 1000);
  const where = {
    clientId_platform_externalId: { clientId, platform: "YOUTUBE" as const, externalId: me.sub },
  };
  // A plain reconnect keeps the comment access this connection already had, as
  // long as Google still grants it. Google also returns access that was allowed
  // for another client, and that alone doesn't switch comments on here.
  const before = await prisma.socialAccount.findUnique({ where, select: { scopes: true } });
  const canComment =
    has("youtube.force-ssl") && (comments || !!before?.scopes?.includes("youtube.force-ssl"));
  // Written on reconnect too: publish.ts reads it to tell an account
  // connected before comment access was requested.
  const scopes = `youtube.upload${canComment ? " youtube.force-ssl" : ""} openid email profile`;

  await prisma.socialAccount.upsert({
    where,
    update: {
      accessToken: encrypt(token.access_token),
      // Google only returns a refresh token on first consent - keep the old one
      // if this grant didn't include a new one.
      ...(token.refresh_token
        ? { refreshToken: encrypt(token.refresh_token) }
        : {}),
      tokenExpires,
      displayName,
      scopes,
    },
    create: {
      clientId,
      platform: "YOUTUBE",
      externalId: me.sub,
      displayName,
      accessToken: encrypt(token.access_token),
      refreshToken: token.refresh_token ? encrypt(token.refresh_token) : null,
      tokenExpires,
      scopes,
    },
  });

  return NextResponse.redirect(
    publicUrl(
      comments && !canComment ? "/clients?error=youtube_comments_unticked" : "/clients?connected=youtube",
      req,
    ),
  );
}
