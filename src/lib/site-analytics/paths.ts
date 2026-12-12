// Which pages Cue's own analytics counts, shared by the browser tracker and
// the /api/track route (which checks again, since anyone can post to it).
// Only the public marketing pages: never the app, the admin panel, client bio
// pages (/b/*, counted by BioClick), checkout, invites or OAuth screens.

const TRACKED = new Set([
  "/",
  "/pricing",
  "/help",
  "/about",
  "/contact",
  "/login",
  "/privacy",
  "/terms",
  "/refund-policy",
  "/shipping-policy",
  "/data-deletion",
]);

/** Query parameters that may be sent and kept. Anything else in a link is never read. */
export const UTM_PARAMS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "gclid", "fbclid"] as const;

/** "/help/" and "/help" are the same page. */
export function normalizePath(path: string): string {
  const bare = path.split(/[?#]/)[0] || "/";
  return bare.length > 1 ? bare.replace(/\/+$/, "") || "/" : bare;
}

export function isTrackedPath(path: string): boolean {
  const p = normalizePath(path);
  return TRACKED.has(p) || /^\/help\/[a-z0-9-]{1,100}$/.test(p);
}
