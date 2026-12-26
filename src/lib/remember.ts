/** Keeps a choice in this browser for a year. The server reads it on the next visit. */
export function remember(cookie: string, value: string) {
  const secure = process.env.NODE_ENV === "production" ? "; secure" : "";
  document.cookie = `${cookie}=${value}; path=/; max-age=31536000; samesite=lax${secure}`;
}
