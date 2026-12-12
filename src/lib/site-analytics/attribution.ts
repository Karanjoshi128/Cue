/**
 * Where a visit came from, worked out on its first page. Precedence: UTM
 * tags, then ad click ids, then the referrer (an Android app, an AI
 * assistant, a search engine, a social site, any other site), then the
 * in-app browser, otherwise "direct".
 */

export type Medium = "search" | "social" | "ai" | "referral" | "email" | "paid" | "direct";

export type Arrival = {
  /** Host and path of the page before, without its query. */
  referrer: string | null;
  /** "google", "instagram", "chatgpt.com", "direct", or utm_source. */
  source: string;
  medium: Medium | string;
  campaign: string | null;
};

const AI_HOST =
  /(^|\.)(chatgpt\.com|openai\.com|perplexity\.ai|gemini\.google\.com|bard\.google\.com|claude\.ai|copilot\.microsoft\.com|meta\.ai|grok\.com|x\.ai|deepseek\.com|you\.com|phind\.com)$/;
const AI_NAMES = new Set(["chatgpt", "openai", "perplexity", "gemini", "bard", "claude", "copilot", "grok", "deepseek", "meta.ai"]);

const SEARCH: [RegExp, string][] = [
  [/(^|\.)google\./, "google"],
  [/(^|\.)bing\.com$/, "bing"],
  [/(^|\.)duckduckgo\.com$/, "duckduckgo"],
  [/(^|\.)yahoo\./, "yahoo"],
  [/(^|\.)yandex\./, "yandex"],
  [/(^|\.)ecosia\.org$/, "ecosia"],
  [/(^|\.)brave\.com$/, "brave"],
  [/(^|\.)baidu\.com$/, "baidu"],
];

const SOCIAL: [RegExp, string][] = [
  [/(^|\.)instagram\.com$/, "instagram"],
  [/(^|\.)(facebook\.com|fb\.com|fb\.me)$/, "facebook"],
  [/(^|\.)(youtube\.com|youtu\.be)$/, "youtube"],
  [/(^|\.)(t\.co|twitter\.com|x\.com)$/, "x"],
  [/(^|\.)(whatsapp\.com|wa\.me)$/, "whatsapp"],
  [/(^|\.)(linkedin\.com|lnkd\.in)$/, "linkedin"],
  [/(^|\.)reddit\.com$/, "reddit"],
  [/(^|\.)pinterest\./, "pinterest"],
  [/(^|\.)threads\.(net|com)$/, "threads"],
  [/(^|\.)(telegram\.org|telegram\.me|t\.me)$/, "telegram"],
  [/(^|\.)news\.ycombinator\.com$/, "hackernews"],
  [/(^|\.)producthunt\.com$/, "producthunt"],
];

const EMAIL_HOST = /(^|\.)(mail\.google\.com|outlook\.live\.com|outlook\.office\.com|mail\.yahoo\.com|mail\.zoho\.(com|in))$/;

/** Android apps open links with their package name as the referrer. */
const APPS: Record<string, [source: string, medium: Medium]> = {
  "com.instagram.android": ["instagram", "social"],
  "com.facebook.katana": ["facebook", "social"],
  "com.facebook.orca": ["messenger", "social"],
  "com.whatsapp": ["whatsapp", "social"],
  "com.whatsapp.w4b": ["whatsapp", "social"],
  "com.google.android.gm": ["gmail", "email"],
  "com.google.android.googlequicksearchbox": ["google", "search"],
  "com.google.android.youtube": ["youtube", "social"],
  "org.telegram.messenger": ["telegram", "social"],
  "com.linkedin.android": ["linkedin", "social"],
  "com.twitter.android": ["x", "social"],
  "com.openai.chatgpt": ["chatgpt", "ai"],
};

/** utm_medium in the words the dashboard groups by; anything else is kept as written. */
function mediumOfTag(tag: string): string {
  if (/^(cpc|ppc|paid|paidsocial|paid[_-]social|paidsearch|paid[_-]search|ads?|display|cpm|retargeting)$/.test(tag)) return "paid";
  if (/^(e-?mail|newsletter)$/.test(tag)) return "email";
  if (/^(social|social[_-]media|sm|organic[_-]social)$/.test(tag)) return "social";
  if (/^(organic|search|seo)$/.test(tag)) return "search";
  if (/^(ai|llm|chatbot)$/.test(tag)) return "ai";
  if (/^(referral|ref|partner|affiliate)$/.test(tag)) return "referral";
  return tag;
}

/** A medium for a utm_source given without utm_medium. */
function mediumOfSource(source: string): Medium {
  if (AI_NAMES.has(source) || AI_HOST.test(source)) return "ai";
  if (SOCIAL.some(([p, name]) => name === source || p.test(source))) return "social";
  if (SEARCH.some(([p, name]) => name === source || p.test(source))) return "search";
  if (/mail|newsletter/.test(source)) return "email";
  return "referral";
}

type Referrer = { url: string; host: string; app: string | null };

const bare = (host: string) => host.toLowerCase().replace(/^www\./, "");

function parseReferrer(raw: string | null | undefined, ownHost: string | null): Referrer | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol === "android-app:") {
    const app = url.hostname.toLowerCase();
    return app ? { url: `android-app://${app}`.slice(0, 300), host: app, app } : null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const host = bare(url.hostname);
  // Cue's own pages are not an arrival.
  if (ownHost && host === bare(ownHost.split(":")[0] ?? "")) return null;
  return { url: `${host}${url.pathname === "/" ? "" : url.pathname}`.slice(0, 300), host, app: null };
}

export function arrivalOf(input: {
  utm?: Partial<Record<string, string>>;
  referrer?: string | null;
  ownHost: string | null;
  userAgent: string;
}): Arrival {
  const tag = (key: string) => input.utm?.[key]?.trim().toLowerCase().slice(0, 100) || null;
  const ref = parseReferrer(input.referrer, input.ownHost);
  const referrer = ref?.url ?? null;
  const campaign = tag("utm_campaign");

  const utmSource = tag("utm_source");
  if (utmSource) {
    const medium = tag("utm_medium");
    const source = bare(utmSource);
    return { referrer, source, medium: medium ? mediumOfTag(medium) : mediumOfSource(source), campaign };
  }

  // Ad clicks carry a click id even on untagged links.
  if (tag("gclid")) return { referrer, source: "google", medium: "paid", campaign };
  if (tag("fbclid")) {
    const insta = ref?.host.includes("instagram") || /Instagram/.test(input.userAgent);
    // fbclid is added to every outbound link on Facebook and Instagram, paid or not.
    return { referrer, source: insta ? "instagram" : "facebook", medium: "social", campaign };
  }

  if (ref) {
    if (ref.app) {
      const [source, medium] = APPS[ref.app] ?? [ref.app, "referral"];
      return { referrer, source, medium, campaign };
    }
    if (AI_HOST.test(ref.host) || (ref.host === "bing.com" && /^bing\.com\/chat/.test(ref.url))) {
      return { referrer, source: ref.host, medium: "ai", campaign };
    }
    for (const [pattern, source] of SEARCH) {
      if (pattern.test(ref.host)) return { referrer, source, medium: "search", campaign };
    }
    for (const [pattern, source] of SOCIAL) {
      if (pattern.test(ref.host)) return { referrer, source, medium: "social", campaign };
    }
    if (EMAIL_HOST.test(ref.host)) return { referrer, source: ref.host, medium: "email", campaign };
    return { referrer, source: ref.host, medium: "referral", campaign };
  }

  // No referrer, but the in-app browser gives it away.
  if (/Instagram/.test(input.userAgent)) return { referrer, source: "instagram", medium: "social", campaign };
  if (/FBAN|FBAV|FB_IAB/.test(input.userAgent)) return { referrer, source: "facebook", medium: "social", campaign };
  if (/LinkedInApp/.test(input.userAgent)) return { referrer, source: "linkedin", medium: "social", campaign };

  return { referrer: null, source: "direct", medium: "direct", campaign };
}
