import { NextRequest, NextResponse } from "next/server";
import { connectingUser, startOAuthState } from "@/lib/oauth-guard";
import { prisma } from "@/lib/prisma";
import { linkedinPagesConfigured, PAGE_SCOPES } from "@/lib/linkedin-pages";
import { publicUrl } from "@/lib/public-url";

export const dynamic = "force-dynamic";

// Kicks off LinkedIn OAuth for Company Pages, on the separate Community
// Management app. The client card it started from rides in `state`, with a
// nonce the callback checks against a cookie so a forged callback can't
// slip someone else's Pages into this workspace.
export async function GET(req: NextRequest) {
  const clientId = req.nextUrl.searchParams.get("clientId");
  if (!clientId) {
    return NextResponse.json({ error: "Missing clientId" }, { status: 400 });
  }
  const user = await connectingUser(req, "linkedin");
  if (user instanceof NextResponse) return user;
  const owned = await prisma.client.findFirst({
    where: { id: clientId, workspaceId: user.workspaceId },
    select: { id: true },
  });
  if (!owned) {
    return NextResponse.redirect(publicUrl("/clients?error=not_your_client", req));
  }
  if (!linkedinPagesConfigured()) {
    return NextResponse.redirect(
      publicUrl("/clients?error=linkedin_pages_not_configured", req),
    );
  }

  const redirectUri = `${process.env.APP_URL ?? req.nextUrl.origin}/api/oauth/linkedin-page/callback`;
  const { state, attach } = startOAuthState("linkedin-page", { clientId });

  const url = new URL("https://www.linkedin.com/oauth/v2/authorization");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", process.env.LINKEDIN_PAGES_CLIENT_ID!);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("scope", PAGE_SCOPES);

  return attach(NextResponse.redirect(url.toString()));
}
