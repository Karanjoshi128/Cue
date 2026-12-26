import { NextResponse, type NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { sessionCookieOptions } from "@/lib/supabase/cookie-options";
import { authFetch, isSupabaseConfigured } from "@/lib/supabase/server";

/*
 * Keeps the Supabase session fresh. Access tokens expire after an hour, and a
 * Server Component can't write cookies, so without this every render after
 * that hour refreshed the token again and threw the result away. A page's
 * link prefetches then spent Supabase's refresh rate limit in seconds and the
 * page failed as signed out. Here the refresh happens once, and the new
 * cookies go to both the page being rendered and the browser.
 *
 * It only refreshes; who may see what is still decided by getAuth.
 */
export async function proxy(request: NextRequest) {
  // Signed-out visitors (the marketing site) have nothing to refresh.
  if (!isSupabaseConfigured() || !request.cookies.getAll().some((c) => c.name.startsWith("sb-"))) {
    return NextResponse.next();
  }

  let response = NextResponse.next({ request });
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookieOptions: sessionCookieOptions,
      global: { fetch: authFetch() },
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet, headers) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options),
          );
          // Cache-busting headers, so a CDN never serves one person's cookies to another.
          Object.entries(headers ?? {}).forEach(([k, v]) => response.headers.set(k, v));
        },
      },
    },
  );
  // Refreshes the session only when the token has expired.
  await supabase.auth.getClaims();
  return response;
}

export const config = {
  matcher: [
    // Pages, and the routes that use the browser session. Not static files or
    // images, nor the routes that know who asks in another way: before this
    // runs, Next reads the whole request into memory, also a stranger's.
    "/((?!_next/static|_next/image|api/(?:cron|v1|mcp|track|mobile|webhooks|mailer|health|automations/click|oauth/(?:register|token|metadata))(?:/|$)|.*\\.(?:svg|png|jpg|jpeg|gif|webp|avif|ico|txt|xml|webmanifest|mp4)$).*)",
  ],
};
