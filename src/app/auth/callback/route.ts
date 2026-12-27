import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { safeNext } from "@/lib/safe-next";
import { publicUrl } from "@/lib/public-url";
import { log } from "@/lib/log";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const code = req.nextUrl.searchParams.get("code");
  if (code) {
    const supabase = await createClient();
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    if (error) {
      // Don't silently bounce to "/" (which just loops back to /login).
      // Surface the reason so a failed magic link is diagnosable.
      log.error("auth/callback", "code exchange failed", { err: error.message });
      return NextResponse.redirect(
        publicUrl(`/login?error=${encodeURIComponent(error.message)}`, req),
      );
    }
  }
  const next = safeNext(req.nextUrl.searchParams.get("next")) ?? "/dashboard";
  return NextResponse.redirect(publicUrl(next, req));
}
