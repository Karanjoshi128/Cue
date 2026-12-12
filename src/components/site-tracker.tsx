"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { startEngagement, trackPage } from "@/lib/site-analytics/tracker";

/**
 * Cue's own cookie-free analytics for the public pages (src/lib/site-analytics).
 * Mounted once in the root layout; follows client-side navigation. Which
 * paths count is decided in the tracker, so the app and admin send nothing.
 */
export function SiteTracker() {
  const pathname = usePathname();

  useEffect(() => startEngagement(), []);

  useEffect(() => {
    if (pathname) trackPage(pathname);
  }, [pathname]);

  return null;
}
