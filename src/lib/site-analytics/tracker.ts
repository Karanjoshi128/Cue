import { isTrackedPath, normalizePath, UTM_PARAMS } from "@/lib/site-analytics/paths";

/**
 * Browser half of Cue's own analytics (server half: ingest.ts). No cookies
 * and no localStorage: the only thing kept is a random visit id in
 * sessionStorage, which the browser drops when the tab closes. Browser only.
 */

const ENDPOINT = "/api/track";
const VISIT_KEY = "cue_visit";
/** Idle time that ends a visit, as analytics tools count one. */
const VISIT_IDLE_MS = 30 * 60_000;
/** No tap, scroll or key for this long: nobody is reading. */
const IDLE_MS = 30_000;
/** How often engaged time is sent while someone reads, so long reads and the live view work. */
const HEARTBEAT_MS = 30_000;

/**
 * Signed in to Cue: a Supabase session cookie (as useSignedIn reads it), or
 * the local-dev sign-in cookie. Their visits aren't counted: that's Karan
 * and customers opening their own site. The server checks the same again.
 */
const SIGNED_IN = /(?:^|;\s*)(?:sb-[^=]+-auth-token(?:\.\d+)?|cue_dev_user)=/;

function uuid(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // randomUUID needs https; a phone testing over the LAN doesn't have it.
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

let memoryVisit: { id: string; at: number } | null = null;

/** This tab's visit id; a new one after 30 minutes without a page or a heartbeat. */
function visitKey(): string {
  const now = Date.now();
  let visit = memoryVisit;
  try {
    const raw = sessionStorage.getItem(VISIT_KEY);
    if (raw) visit = JSON.parse(raw) as { id: string; at: number };
  } catch {
    // Storage blocked: the copy in memory will do.
  }
  if (!visit || typeof visit.id !== "string" || !(now - Number(visit.at) <= VISIT_IDLE_MS)) visit = { id: uuid(), at: now };
  memoryVisit = { id: visit.id, at: now };
  try {
    sessionStorage.setItem(VISIT_KEY, JSON.stringify(memoryVisit));
  } catch {
    // As above.
  }
  return visit.id;
}

/** Keeps the visit going while someone is still reading the same page. */
function touchVisit(id: string): void {
  if (memoryVisit?.id !== id) return;
  memoryVisit = { id, at: Date.now() };
  try {
    sessionStorage.setItem(VISIT_KEY, JSON.stringify(memoryVisit));
  } catch {
    // As above.
  }
}

function post(message: Record<string, unknown>, beacon: boolean): void {
  const body = JSON.stringify(message);
  // A beacon outlives a closing page; text/plain is the type every browser accepts for one.
  if (beacon && typeof navigator.sendBeacon === "function") {
    if (navigator.sendBeacon(ENDPOINT, new Blob([body], { type: "text/plain" }))) return;
  }
  void fetch(ENDPOINT, {
    method: "POST",
    body,
    headers: { "content-type": "text/plain" },
    credentials: "same-origin",
    keepalive: true,
  }).catch(() => undefined);
}

// ── the page being read ───────────────────────────────────
let page: { pv: string; visit: string; path: string; at: number } | null = null;
let engagedMs = 0;
let lastTick = 0;
let lastInput = 0;
let firstView = true;

/** Adds the time since the last tick, but only while visible and someone was active. */
function tick(visible = document.visibilityState === "visible"): void {
  const now = performance.now();
  if (visible) engagedMs += Math.max(0, Math.min(now, lastInput + IDLE_MS) - lastTick);
  lastTick = now;
}

function flushTime(beacon: boolean): void {
  if (!page) return;
  tick();
  const seconds = Math.floor(engagedMs / 1000);
  if (seconds < 1) return;
  engagedMs -= seconds * 1000;
  touchVisit(page.visit);
  post({ type: "time", visit: page.visit, pv: page.pv, s: Math.min(seconds, 1800) }, beacon);
}

function utmOf(search: string): Record<string, string> | undefined {
  const params = new URLSearchParams(search);
  const kept: Record<string, string> = {};
  for (const key of UTM_PARAMS) {
    const value = params.get(key);
    if (value) kept[key] = value.slice(0, 200);
  }
  return Object.keys(kept).length ? kept : undefined;
}

/** Called on the first page and on every route change. */
export function trackPage(rawPath: string): void {
  const path = normalizePath(rawPath);
  // React runs a new effect twice in development.
  if (page && page.path === path && performance.now() - page.at < 1000) return;

  flushTime(false);
  if (!isTrackedPath(path) || SIGNED_IN.test(document.cookie)) {
    page = null;
    return;
  }
  const visit = visitKey();
  const pv = uuid();
  const now = performance.now();
  page = { pv, visit, path, at: now };
  engagedMs = 0;
  lastTick = now;
  lastInput = now;

  // The referrer means something only on the first page of the tab.
  const ref = firstView && document.referrer ? document.referrer.slice(0, 1000) : undefined;
  firstView = false;

  post(
    {
      type: "view",
      visit,
      pv,
      path,
      ref,
      utm: utmOf(window.location.search),
      screen: `${window.screen.width}x${window.screen.height}`,
      lang: navigator.language?.slice(0, 35),
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone?.slice(0, 60),
    },
    false,
  );
}

/** Counts engaged time and sends it. Returns the cleanup. */
export function startEngagement(): () => void {
  const onInput = () => {
    tick();
    lastInput = performance.now();
  };
  const onVisibility = () => {
    if (document.visibilityState === "hidden") {
      // Already hidden when this runs, but the time up to now was visible.
      tick(true);
      flushTime(true);
    } else {
      lastTick = performance.now();
      lastInput = lastTick;
    }
  };
  const onHide = () => flushTime(true);
  // The heartbeat: sends nothing unless there's at least a second of engaged time.
  const timer = window.setInterval(() => flushTime(false), HEARTBEAT_MS);

  const events = ["pointerdown", "pointermove", "keydown", "scroll", "wheel", "touchstart"];
  for (const name of events) window.addEventListener(name, onInput, { passive: true });
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", onHide);

  return () => {
    window.clearInterval(timer);
    for (const name of events) window.removeEventListener(name, onInput);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", onHide);
  };
}
