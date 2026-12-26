// A stand-in for Cue's sign-in server (GoTrue, under /auth/v1), with just
// enough of it for the browser tests. Like the real one it signs its tokens
// with ES256, publishes the key, and swaps the refresh token at each refresh;
// the old one keeps working for REUSE_S, because one page view can renew a
// session several times at once. Every code is SIGN_IN_CODE; nothing is sent.
// TOO_MANY_CODE gets the answer to someone who has tried too many, and the
// addresses in NO_CODE_FOR the answers to someone who can't have a code now.
// It fails when CANT_SIGN_OUT signs out. The token of DOWN_FOR is one that Cue
// has to ask about each time, and POST /down {"down": true} ends the answers.
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";

export const SIGN_IN_CODE = "424242";
const TOO_MANY_CODE = "429429";
const NO_CODE_FOR = {
  "asked-again@example.com": [429, "over_email_send_rate_limit", "For security purposes, you can only request this after 43 seconds."],
  "last-second@example.com": [429, "over_email_send_rate_limit", "For security purposes, you can only request this after 0 seconds."],
  "busy-hour@example.com": [429, "over_email_send_rate_limit", "email rate limit exceeded"],
  "mail-is-down@example.com": [500, "unexpected_failure", "Error sending magic link email"],
};
const CANT_SIGN_OUT = "cant-sign-out@example.com";
const DOWN_FOR = "server-is-down@example.com";
const LIFE_S = 3600;
const REUSE_S = 10; // GOTRUE_SECURITY_REFRESH_TOKEN_REUSE_INTERVAL on the server

/** @param {string} origin where the browser finds the site, e.g. http://localhost:3489 */
export function createFakeAuth(origin) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const kid = randomUUID();
  const jwk = { ...publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig", key_ops: ["verify"] };
  const users = new Map(); // email → user
  const tokens = new Map(); // refresh token → { session, usedAt }
  let down = false;

  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  function accessToken({ user, id, signedInAt }, now) {
    const alg = user.email === DOWN_FOR ? "HS256" : "ES256";
    const body = `${part({ alg, typ: "JWT", kid })}.${part({
      iss: `${origin}/auth/v1`, sub: user.id, aud: "authenticated", role: "authenticated", email: user.email,
      iat: now, exp: now + LIFE_S, session_id: id, aal: "aal1", amr: [{ method: "otp", timestamp: signedInAt }],
      app_metadata: user.app_metadata, user_metadata: {}, is_anonymous: false,
    })}`;
    const signature = sign("sha256", Buffer.from(body), { key: privateKey, dsaEncoding: "ieee-p1363" });
    return `${body}.${signature.toString("base64url")}`;
  }
  function open(session, keepRefreshToken = false) {
    const now = Math.floor(Date.now() / 1000);
    if (!keepRefreshToken) tokens.set((session.refresh = randomUUID()), { session });
    return {
      access_token: accessToken(session, now), token_type: "bearer", expires_in: LIFE_S, expires_at: now + LIFE_S,
      refresh_token: session.refresh, user: session.user,
    };
  }
  function userFor(email) {
    if (!users.has(email)) {
      const at = new Date().toISOString();
      users.set(email, {
        id: randomUUID(), aud: "authenticated", role: "authenticated", email, email_confirmed_at: at, confirmed_at: at,
        last_sign_in_at: at, app_metadata: { provider: "email", providers: ["email"] }, user_metadata: {}, identities: [],
        created_at: at, updated_at: at, is_anonymous: false,
      });
    }
    return users.get(email);
  }

  /** Whose token came with a request. */
  const emailIn = (req) => JSON.parse(Buffer.from(req.headers.authorization.split(".")[1], "base64url")).email;

  /** Answers one request under /auth/v1. */
  return async function handle(req, res) {
    const url = new URL(req.url, origin);
    const route = `${req.method} ${url.pathname.replace("/auth/v1", "")}`;
    let raw = "";
    for await (const chunk of req.setEncoding("utf8")) raw += chunk;
    const input = raw ? JSON.parse(raw) : {};
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    // The shape the client asks for, and the header without which it looks for an older one.
    const refuse = (status, code, message) => {
      res.setHeader("x-supabase-api-version", "2024-01-01");
      return send(status, { code, message });
    };

    if (route === "GET /.well-known/jwks.json") return send(200, { keys: [jwk] });
    if (route === "POST /otp") return NO_CODE_FOR[input.email] ? refuse(...NO_CODE_FOR[input.email]) : send(200, {});
    if (route === "POST /verify") {
      if (input.token === TOO_MANY_CODE) return refuse(429, "over_request_rate_limit", "Request rate limit reached");
      if (input.token !== SIGN_IN_CODE) return refuse(403, "otp_expired", "Token has expired or is invalid");
      return send(200, open({ user: userFor(input.email), id: randomUUID(), signedInAt: Math.floor(Date.now() / 1000) }));
    }
    if (route === "POST /token" && url.searchParams.get("grant_type") === "refresh_token") {
      const token = tokens.get(input.refresh_token);
      if (!token) return refuse(400, "refresh_token_not_found", "Invalid Refresh Token: Refresh Token Not Found");
      const used = token.usedAt !== undefined;
      if (used && Date.now() - token.usedAt > REUSE_S * 1000) return refuse(400, "refresh_token_already_used", "Invalid Refresh Token: Already Used");
      token.usedAt ??= Date.now();
      return send(200, open(token.session, used));
    }
    if (route === "GET /user") return down ? send(503, {}) : send(200, userFor(emailIn(req)));
    if (route === "POST /down") {
      down = input.down;
      return send(204);
    }
    if (route === "POST /logout") return emailIn(req) === CANT_SIGN_OUT ? send(503, {}) : send(204);
    return refuse(404, "not_found", `The stand-in sign-in server doesn't know ${route}`);
  };
}
