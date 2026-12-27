import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { createClient, isSupabaseConfigured } from "@/lib/supabase/server";
import { log } from "@/lib/log";
import { safeNext } from "@/lib/safe-next";
import { publicUrl } from "@/lib/public-url";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  // Cue's own pages link here, and a typed or bookmarked URL is fine too.
  // A link or redirect from another site isn't: any page could otherwise
  // sign visitors out of Cue on every device. Browsers say which it is.
  if (req.headers.get("sec-fetch-site") === "cross-site") {
    return NextResponse.redirect(publicUrl("/dashboard", req));
  }
  if (isSupabaseConfigured()) {
    const supabase = await createClient();
    const { error } = await supabase.auth.signOut();
    if (error) {
      // The sign-in service didn't answer, so the session lives on there and
      // the library kept its cookies. Whoever signs out still has to end up
      // signed out in this browser.
      log.error("logout", "signed out in this browser only", { err: error });
      const jar = await cookies();
      for (const { name } of jar.getAll()) if (name.startsWith("sb-")) jar.delete(name);
    }
  }
  // ?next= lets the invite page send a wrong-account visitor back to sign in.
  const next = safeNext(req.nextUrl.searchParams.get("next")) ?? "/login";
  return NextResponse.redirect(publicUrl(next, req));
}
