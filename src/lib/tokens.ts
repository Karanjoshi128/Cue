import type { Platform, SocialAccount } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { decrypt, encrypt } from "@/lib/crypto";
import { log } from "@/lib/log";
import { linkedinCredentials } from "@/lib/linkedin-pages";

export interface RefreshedToken {
  accessToken: string;
  refreshToken?: string;
  expiresAt: Date;
}

/**
 * The provider rejected the stored refresh token itself (revoked, or Google's
 * 7-day limit on apps still in Testing). Retrying can't help; only
 * reconnecting the account does.
 */
export class ReconnectRequiredError extends Error {
  name = "ReconnectRequiredError";
}

const YOUTUBE_RECONNECT =
  "YouTube connection expired or was revoked. Reconnect the channel in Clients, then retry this post.";
const INSTAGRAM_RECONNECT =
  "Instagram connection expired. Reconnect the account in Clients, then retry this post.";

const REFRESH_TIMEOUT_MS = 15_000;

/**
 * Exchanges a stored refresh token for a fresh access token. Returns null when
 * the platform refuses (caller keeps using the existing token / surfaces a
 * warning), except for a dead YouTube refresh token, which throws
 * ReconnectRequiredError. Throws too when the platform doesn't answer.
 * Shared by the keepalive cron (proactive, ~5-day cycle) and publish-time
 * refresh (YouTube's Google tokens live ~1h, so they're renewed here).
 * `externalId` picks the LinkedIn app: Pages use the Community Management app.
 */
export async function refreshAccessToken(
  platform: Platform,
  refreshToken: string,
  externalId?: string,
): Promise<RefreshedToken | null> {
  if (platform === "LINKEDIN") {
    const app = linkedinCredentials(externalId);
    const res = await fetch("https://www.linkedin.com/oauth/v2/accessToken", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: app.clientId,
        client_secret: app.clientSecret,
      }),
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      access_token: string;
      expires_in: number;
      refresh_token?: string;
    };
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: new Date(Date.now() + data.expires_in * 1000),
    };
  }

  if (platform === "INSTAGRAM") {
    // Instagram Login long-lived tokens refresh themselves (the token IS the
    // refresh credential) on graph.instagram.com, extending another ~60 days.
    const res = await fetch(
      `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${refreshToken}`,
      { signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS) },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      access_token: string;
      expires_in: number;
    };
    return {
      accessToken: data.access_token,
      expiresAt: new Date(Date.now() + data.expires_in * 1000),
    };
  }

  if (platform === "YOUTUBE") {
    // Google access tokens expire in ~1h; the refresh token is long-lived and
    // usually not re-issued, so we keep the stored one when none comes back.
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: process.env.GOOGLE_CLIENT_ID ?? "",
        client_secret: process.env.GOOGLE_CLIENT_SECRET ?? "",
      }),
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as {
        error?: string;
      } | null;
      if (body?.error === "invalid_grant") {
        throw new ReconnectRequiredError(YOUTUBE_RECONNECT);
      }
      return null;
    }
    const data = (await res.json()) as {
      access_token: string;
      expires_in: number;
      refresh_token?: string;
    };
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: new Date(Date.now() + data.expires_in * 1000),
    };
  }

  return null;
}

/**
 * The token that renews an account's access. Instagram has no separate one: its
 * access token renews itself, and the refresh token stored when the account was
 * connected ends after 60 days.
 */
export function renewalToken(account: Pick<SocialAccount, "platform" | "accessToken" | "refreshToken">): string {
  return decrypt(account.platform === "INSTAGRAM" || !account.refreshToken ? account.accessToken : account.refreshToken);
}

type RefreshableAccount = Pick<
  SocialAccount,
  "id" | "platform" | "externalId" | "accessToken" | "refreshToken" | "tokenExpires"
>;

/**
 * Returns a valid access token for `account`, refreshing + persisting it first
 * when it's within `bufferMs` of expiry and a refresh token exists. Falls back
 * to the stored token when refresh isn't possible or fails. This is the hook
 * that keeps short-lived YouTube (Google) tokens usable at publish time.
 *
 * It throws when that can't work: a dead YouTube or Instagram connection
 * (ReconnectRequiredError), or no answer from the platform once the stored
 * token has run out. The post then says what to do, not the platform's bare 401.
 */
export async function ensureFreshAccessToken(
  account: RefreshableAccount,
  bufferMs = 5 * 60 * 1000,
): Promise<string> {
  const ranOut = account.tokenExpires !== null && account.tokenExpires.getTime() <= Date.now();
  if (ranOut && account.platform === "YOUTUBE" && !account.refreshToken) {
    throw new ReconnectRequiredError(YOUTUBE_RECONNECT);
  }
  // Instagram only renews access that still works.
  if (ranOut && account.platform === "INSTAGRAM") {
    throw new ReconnectRequiredError(INSTAGRAM_RECONNECT);
  }

  if (account.refreshToken && account.tokenExpires && account.tokenExpires.getTime() - Date.now() < bufferMs) {
    const renewWith = renewalToken(account);
    let next: RefreshedToken | null;
    try {
      next = await refreshAccessToken(account.platform, renewWith, account.externalId);
    } catch (err) {
      if (err instanceof ReconnectRequiredError) {
        // Drop the dead refresh token: Clients then shows "Reconnect needed"
        // and the dashboard counts it, until the OAuth callback stores a new one.
        await prisma.socialAccount.update({
          where: { id: account.id },
          data: { refreshToken: null },
        });
        throw err;
      }
      log.error("tokens", "refresh failed", { platform: account.platform, accountId: account.id, err });
      if (ranOut) {
        throw new Error("The platform didn't answer while Cue renewed this account's access. Try again in a few minutes.");
      }
      next = null;
    }
    if (next) {
      await prisma.socialAccount.update({
        where: { id: account.id },
        data: {
          accessToken: encrypt(next.accessToken),
          tokenExpires: next.expiresAt,
          ...(next.refreshToken
            ? { refreshToken: encrypt(next.refreshToken) }
            : {}),
        },
      });
      return next.accessToken;
    }
  }

  return decrypt(account.accessToken);
}

/**
 * Revokes a just-disconnected YouTube account's grant at Google. A Google
 * refresh token otherwise stays valid until revoked, outliving the
 * connection (and lingering in database backups). Revoking ends the grant
 * for every connection made with that Google account, so it's skipped while
 * another client still uses the same account. Best effort: never throws.
 */
export async function revokeGoogleGrant(account: {
  platform: Platform;
  externalId: string;
  accessToken: string;
  refreshToken: string | null;
}): Promise<void> {
  if (account.platform !== "YOUTUBE") return;
  try {
    const stillUsed = await prisma.socialAccount.count({
      where: { platform: "YOUTUBE", externalId: account.externalId },
    });
    if (stillUsed > 0) return;
    const token = decrypt(account.refreshToken ?? account.accessToken);
    const res = await fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }),
      signal: AbortSignal.timeout(10_000),
    });
    // 400 means Google had already dropped it (expired or revoked).
    if (!res.ok && res.status !== 400) {
      log.error("tokens", "Google revoke refused", { status: res.status });
    }
  } catch (e) {
    log.error("tokens", "Google revoke failed", { err: e });
  }
}
