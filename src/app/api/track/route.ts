import { rateLimited, recordMessage } from "@/lib/site-analytics/ingest";

// Cue's own cookie-free analytics for the public pages (src/lib/site-analytics).
// Named neutrally so ad blockers' "analytics" rules don't drop it. Takes JSON
// sent as text/plain (navigator.sendBeacon's type). Always answers 204: it
// never says what was recorded, and a failure must never reach the page.

const MAX_BODY = 8 * 1024;

/** Signed in to Cue (or the local-dev sign-in): their own visits aren't counted. */
const SIGNED_IN_COOKIE = /^sb-.+-auth-token(?:\.\d+)?$/;

function done() {
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}

function hostOf(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}

/**
 * The visitor's address, used only in memory (see ingest.ts). Cue sits
 * behind Caddy, which puts the real client first in X-Forwarded-For.
 */
function clientIp(headers: Headers): string | null {
  return headers.get("x-forwarded-for")?.split(",")[0]?.trim() || headers.get("x-real-ip")?.trim() || null;
}

function signedIn(cookieHeader: string | null): boolean {
  if (!cookieHeader) return false;
  return cookieHeader.split(";").some((part) => {
    const name = part.split("=")[0]?.trim() ?? "";
    return SIGNED_IN_COOKIE.test(name) || (process.env.NODE_ENV !== "production" && name === "cue_dev_user");
  });
}

export async function POST(request: Request): Promise<Response> {
  const h = request.headers;
  // Only Cue's own pages may post: browsers always send Origin on a POST.
  const host = h.get("x-forwarded-host") ?? h.get("host");
  const origin = h.get("origin");
  if (!origin || !host || hostOf(origin) !== host) return done();
  if (Number(h.get("content-length") ?? 0) > MAX_BODY) return done();
  if (signedIn(h.get("cookie"))) return done();

  const ip = clientIp(h);
  if (rateLimited(ip)) return done();

  const body = await request.text().catch(() => "");
  if (!body || body.length > MAX_BODY) return done();
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return done();
  }
  try {
    await recordMessage(raw, {
      ip,
      userAgent: (h.get("user-agent") ?? "").slice(0, 500),
      host,
      cfCountry: h.get("cf-ipcountry"),
    });
  } catch (error) {
    // The message only, never the request: it would carry the IP address.
    console.error("[track] not recorded:", error instanceof Error ? error.message : error);
  }
  return done();
}
