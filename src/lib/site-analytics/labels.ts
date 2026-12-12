// Words for the analytics dashboard, shared by its server pages and the live panel.

const regionNames = new Intl.DisplayNames(["en"], { type: "region" });

/** "IN" → "India". Unknown codes are shown as they are. */
export function countryName(code: string | null | undefined): string {
  if (!code) return "Unknown";
  try {
    return regionNames.of(code) ?? code;
  } catch {
    return code;
  }
}

const MEDIUMS: Record<string, string> = {
  search: "Search",
  social: "Social",
  ai: "AI assistant",
  referral: "Link from a site",
  email: "Email",
  paid: "Paid ad",
  direct: "Direct",
};

/** The channel in words; a utm_medium Cue doesn't know is shown as written. */
export function mediumLabel(medium: string): string {
  return MEDIUMS[medium] ?? medium;
}

/** "google" → "Google"; hosts ("chatgpt.com") stay lowercase. */
export function sourceLabel(source: string): string {
  if (source === "direct") return "Direct";
  return source.includes(".") ? source : source.charAt(0).toUpperCase() + source.slice(1);
}

const DEVICES: Record<string, string> = { mobile: "Phone", tablet: "Tablet", desktop: "Computer" };

export function deviceLabel(device: string | null | undefined): string {
  return device ? (DEVICES[device] ?? device) : "Unknown";
}

/** 0 → "0s", 75 → "1m 15s", 3700 → "1h 1m". */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
