import { NextRequest, NextResponse } from "next/server";
import { connectingUser, returnPage, startOAuthState } from "@/lib/oauth-guard";
import { prisma } from "@/lib/prisma";
import { instagramScopes } from "@/lib/automations/config";
import { workspaceFeatureAvailable } from "@/lib/plans";
import { publicUrl } from "@/lib/public-url";

export const dynamic = "force-dynamic";

// Instagram API with Instagram Login (no Facebook Page required).
export async function GET(req: NextRequest) {
  const clientId = req.nextUrl.searchParams.get("clientId");
  if (!clientId) {
    return NextResponse.json({ error: "Missing clientId" }, { status: 400 });
  }
  // Only a member may connect an account to a client in their own workspace.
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
  if (!process.env.META_APP_ID) {
    return NextResponse.redirect(
      publicUrl("/clients?error=instagram_not_configured", req),
    );
  }

  const redirectUri = `${process.env.APP_URL ?? req.nextUrl.origin}/api/oauth/instagram/callback`;
  // Opt-in extras, so a default connect asks only for what App Review covers:
  // ?comments=1 adds comment access (first comments, Reply Desk), and
  // ?automations=1 adds comments plus messages (comment automations, once
  // launched or unlocked early for the workspace).
  const comments = req.nextUrl.searchParams.get("comments") === "1";
  const automations =
    req.nextUrl.searchParams.get("automations") === "1" &&
    (await workspaceFeatureAvailable(user.workspaceId, "ig_automations"));
  const page = returnPage(req.nextUrl.searchParams.get("next"));
  const { state, attach } = startOAuthState("instagram", {
    clientId,
    comments,
    automations,
    next: page === "/clients" ? undefined : page,
  });

  const url = new URL("https://www.instagram.com/oauth/authorize");
  url.searchParams.set("client_id", process.env.META_APP_ID);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", instagramScopes({ comments, automations }).join(","));
  url.searchParams.set("state", state);
  // Always show the Instagram login screen, even if the browser is already
  // signed in. An agency connects many clients' accounts from one browser, so
  // without this the next connect silently reuses whichever account is open.
  url.searchParams.set("force_reauth", "true");

  return attach(NextResponse.redirect(url.toString()));
}
