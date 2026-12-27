import { isIP } from "node:net";
import { log } from "@/lib/log";

// How often one caller may ask, counted in this process's memory. It stops
// floods and guessing. What has to be exact (plan limits, codes per link,
// checkouts per hour) is counted in the database instead: a deploy empties
// these counts, and runs two processes side by side for a few seconds.

const MINUTE = 60_000;

/** At most `max` requests from one caller in every `per` milliseconds. */
const LIMITS = {
  // Each API key and each connected assistant. The busiest minute seen up to
  // December 2026 was 95 requests, from a script reading a queue post by post.
  "api-key": { max: 300, per: MINUTE },
  "api-post": { max: 60, per: MINUTE },
  "api-upload": { max: 60, per: MINUTE },
  "connector-token": { max: 120, per: MINUTE },

  // Each visitor's address. Everyone on claude.ai reaches Cue from the same few
  // addresses, and an office or a mobile network shares one, so these leave room.
  // A token that Cue knows never counts here: strangers can't hold it up.
  "unknown-token": { max: 120, per: MINUTE },
  "oauth-register": { max: 300, per: 15 * MINUTE },
  "oauth-token": { max: 120, per: MINUTE },
  "guest-checkout": { max: 20, per: 15 * MINUTE },
  visit: { max: 120, per: MINUTE },

  // The admin app's sign-in: each address, then each email from that address.
  "mobile-start": { max: 30, per: 15 * MINUTE },
  "mobile-start-email": { max: 3, per: 15 * MINUTE },
  "mobile-verify": { max: 80, per: 15 * MINUTE },
  "mobile-verify-email": { max: 8, per: 15 * MINUTE },
} satisfies Record<string, { max: number; per: number }>;

export type LimitName = keyof typeof LIMITS;

/** Callers remembered for each limit. Past this, the oldest is forgotten. */
export const MAX_CALLERS = 10_000;

type Count = { used: number; until: number };

// On globalThis because Next can load a module once for pages and once for
// API routes, and two copies would count apart.
const shared = globalThis as unknown as { cueRateCounts?: Map<string, Map<string, Count>> };
const counts = (shared.cueRateCounts ??= new Map());

function countsOf(name: string): Map<string, Count> {
  let found = counts.get(name);
  if (!found) counts.set(name, (found = new Map()));
  return found;
}

function startCount(name: string, caller: string, per: number, now: number): Count {
  const all = countsOf(name);
  all.delete(caller);
  // Every count of one limit lasts as long, so the first one in ends first.
  for (const [key, oldest] of all) {
    if (oldest.until > now && all.size < MAX_CALLERS) break;
    all.delete(key);
  }
  const started = { used: 0, until: now + per };
  all.set(caller, started);
  return started;
}

/** Counts one request. Returns 0 to go ahead, or how many seconds to wait. */
export function takeLimit(name: LimitName, who: string | null): number {
  const { max, per } = LIMITS[name];
  const caller = who ?? "unknown";
  const now = Date.now();
  let count = countsOf(name).get(caller);
  if (!count || count.until <= now) count = startCount(name, caller, per, now);
  count.used += 1;
  if (count.used <= max) return 0;
  // Once each time, and never who: it can be someone's address.
  if (count.used === max + 1) log.warn("limits", "a caller passed the limit", { limit: name, max });
  return Math.ceil((count.until - now) / 1000);
}

/**
 * The visitor's address, or null. Caddy drops any X-Forwarded-For a visitor
 * sends and writes the address it sees, so the last value is the true one.
 */
export function clientIp(headers: Headers): string | null {
  const last = headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "";
  return isIP(last) ? last : null;
}

/** For tests. */
export function resetRateLimits(): void {
  counts.clear();
}
