/**
 * What kind of device a visit came from, read from its user agent, and an
 * approximate country. Only coarse names are kept (Chrome, Android, mobile),
 * never the user agent itself. Hand-written, not a parser library: general
 * parsers get the in-app browsers much of the traffic comes from wrong.
 */

export type Device = {
  deviceType: "mobile" | "tablet" | "desktop";
  os: string | null;
  browser: string | null;
};

// Named bots, not any "bot": Cubot is a phone maker. Headless browsers and
// HTTP libraries are scripts, not readers.
const BOT =
  /(?:google|bing|yandex|duckduck|baidu|apple|ads|petal|ahrefs|semrush|mj12|dot|byte|gpt|claude|cc|facebook|twitter|linkedin|slack|telegram|discord|amazon|yeti|seznam|sogou|mojeek|qwant|perplexity|oai-search|chatgpt-user)bot|bot\/\d|\bbot\b|crawl|spider|slurp|facebookexternalhit|facebookcatalog|whatsapp\/|embedly|headless|lighthouse|pagespeed|pingdom|uptime|curl\/|wget|python|axios|node-fetch|undici|go-http|java\/|okhttp|scrapy|phantom|selenium|puppeteer|playwright/i;

export function isBot(userAgent: string): boolean {
  return !userAgent.trim() || BOT.test(userAgent);
}

// In-app browsers first: they also say "Chrome" or "Safari".
const BROWSERS: [RegExp, string][] = [
  [/Instagram/, "Instagram app"],
  [/FBAN|FBAV|FB_IAB|FBIOS/, "Facebook app"],
  [/LinkedInApp/, "LinkedIn app"],
  [/Snapchat/, "Snapchat app"],
  [/\bTwitter/, "X app"],
  [/SamsungBrowser\//, "Samsung Internet"],
  [/MiuiBrowser\//, "Mi Browser"],
  [/UCBrowser\//, "UC Browser"],
  [/OPR\/|OPiOS\/|Opera/, "Opera"],
  [/Edg(?:e|A|iOS)?\//, "Edge"],
  [/YaBrowser\//, "Yandex"],
  [/(?:Firefox|FxiOS)\//, "Firefox"],
  [/; wv\)/, "Android WebView"],
  [/GSA\//, "Google app"],
  [/(?:Chrome|CriOS)\//, "Chrome"],
  [/Version\/[\d.]+.*Safari/, "Safari"],
];

function deviceTypeOf(ua: string): Device["deviceType"] {
  if (/iPad/.test(ua)) return "tablet";
  // Android phones say "Mobile"; Android tablets don't.
  if (/Android/.test(ua) && !/Mobile/.test(ua)) return "tablet";
  if (/Tablet|PlayBook|Silk|Kindle/.test(ua)) return "tablet";
  if (/Mobi|iPhone|iPod|Android|Windows Phone|Opera Mini|IEMobile/.test(ua)) return "mobile";
  return "desktop";
}

function osOf(ua: string): string | null {
  if (/iPad/.test(ua)) return "iPadOS";
  if (/iPhone|iPod/.test(ua)) return "iOS";
  if (/Android/.test(ua)) return "Android";
  if (/Windows/.test(ua)) return "Windows";
  if (/CrOS/.test(ua)) return "ChromeOS";
  if (/Mac OS X|Macintosh/.test(ua)) return "macOS";
  if (/Linux/.test(ua)) return "Linux";
  return null;
}

export function describeDevice(userAgent: string): Device {
  return {
    deviceType: deviceTypeOf(userAgent),
    os: osOf(userAgent),
    browser: BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1] ?? null,
  };
}

/**
 * The browser's time zone → an ISO country code, for the countries most of
 * Cue's visitors are in. A rough guide (a VPN or a travelling laptop fools
 * it), but it needs no IP lookup. Zones not listed give no country.
 */
const ZONE_COUNTRY: Record<string, string> = {
  "Asia/Kolkata": "IN",
  "Asia/Calcutta": "IN",
  "Asia/Kathmandu": "NP",
  "Asia/Dhaka": "BD",
  "Asia/Karachi": "PK",
  "Asia/Colombo": "LK",
  "Asia/Dubai": "AE",
  "Asia/Riyadh": "SA",
  "Asia/Qatar": "QA",
  "Asia/Kuwait": "KW",
  "Asia/Bahrain": "BH",
  "Asia/Muscat": "OM",
  "Asia/Singapore": "SG",
  "Asia/Kuala_Lumpur": "MY",
  "Asia/Jakarta": "ID",
  "Asia/Bangkok": "TH",
  "Asia/Manila": "PH",
  "Asia/Ho_Chi_Minh": "VN",
  "Asia/Saigon": "VN",
  "Asia/Hong_Kong": "HK",
  "Asia/Shanghai": "CN",
  "Asia/Tokyo": "JP",
  "Asia/Seoul": "KR",
  "Asia/Jerusalem": "IL",
  "Asia/Tehran": "IR",
  "Europe/London": "GB",
  "Europe/Dublin": "IE",
  "Europe/Paris": "FR",
  "Europe/Berlin": "DE",
  "Europe/Madrid": "ES",
  "Europe/Rome": "IT",
  "Europe/Amsterdam": "NL",
  "Europe/Brussels": "BE",
  "Europe/Zurich": "CH",
  "Europe/Vienna": "AT",
  "Europe/Stockholm": "SE",
  "Europe/Oslo": "NO",
  "Europe/Copenhagen": "DK",
  "Europe/Helsinki": "FI",
  "Europe/Warsaw": "PL",
  "Europe/Lisbon": "PT",
  "Europe/Istanbul": "TR",
  "Europe/Moscow": "RU",
  "Europe/Kyiv": "UA",
  "Europe/Kiev": "UA",
  "America/New_York": "US",
  "America/Chicago": "US",
  "America/Denver": "US",
  "America/Phoenix": "US",
  "America/Los_Angeles": "US",
  "America/Anchorage": "US",
  "Pacific/Honolulu": "US",
  "America/Detroit": "US",
  "America/Toronto": "CA",
  "America/Vancouver": "CA",
  "America/Edmonton": "CA",
  "America/Winnipeg": "CA",
  "America/Halifax": "CA",
  "America/Mexico_City": "MX",
  "America/Sao_Paulo": "BR",
  "America/Argentina/Buenos_Aires": "AR",
  "America/Bogota": "CO",
  "America/Lima": "PE",
  "America/Santiago": "CL",
  "Africa/Lagos": "NG",
  "Africa/Nairobi": "KE",
  "Africa/Johannesburg": "ZA",
  "Africa/Cairo": "EG",
  "Africa/Casablanca": "MA",
  "Australia/Sydney": "AU",
  "Australia/Melbourne": "AU",
  "Australia/Brisbane": "AU",
  "Australia/Perth": "AU",
  "Australia/Adelaide": "AU",
  "Pacific/Auckland": "NZ",
};

/**
 * Cloudflare's country header when the site is behind its proxy (not yet:
 * Caddy serves Cue directly), else the time zone's country.
 */
export function countryOf(cfCountry: string | null, timeZone: string | undefined): string | null {
  const cf = cfCountry?.trim().toUpperCase();
  // XX is "unknown", T1 is Tor.
  if (cf && /^[A-Z]{2}$/.test(cf) && cf !== "XX" && cf !== "T1") return cf;
  return (timeZone && ZONE_COUNTRY[timeZone]) || null;
}
