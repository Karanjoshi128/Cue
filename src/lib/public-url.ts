// The address people actually reach Cue on.
//
// Behind a reverse proxy, `next start` builds `req.url` from its own listener
// (https://localhost:3001 on the Oracle VM), so a redirect or an OAuth metadata
// URL built from `req.url` points at localhost. Caddy passes the visitor's Host
// header through unchanged and sets X-Forwarded-Proto (and X-Forwarded-Host),
// replacing any the client sent, so the origin is rebuilt from those. On Vercel
// and in `next dev` the headers agree with `req.url`, so nothing changes there.

function firstValue(header: string | null): string | null {
  const v = header?.split(",")[0]?.trim();
  return v ? v : null;
}

/** The public origin of a request, e.g. "https://trycue.space". */
export function requestOrigin(req: Request): string {
  const url = new URL(req.url);
  const host =
    firstValue(req.headers.get("x-forwarded-host")) ?? firstValue(req.headers.get("host")) ?? url.host;
  const proto = firstValue(req.headers.get("x-forwarded-proto")) ?? url.protocol.replace(/:$/, "");
  return `${proto}://${host}`;
}

/** An absolute URL for a path on the public origin, for redirects. */
export function publicUrl(path: string, req: Request): URL {
  return new URL(path, requestOrigin(req));
}
