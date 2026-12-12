"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { formatDistanceToNowStrict } from "date-fns";
import type { LiveVisit } from "@/lib/site-analytics/reports";
import { countryName, deviceLabel, mediumLabel, sourceLabel } from "@/lib/site-analytics/labels";

const POLL_MS = 15_000;

/**
 * "Live now" on /admin/analytics: visits with a page or a heartbeat in the
 * last two minutes. Asks again every 15 seconds while the tab is in view.
 */
export function LiveVisitors({ initial }: { initial: LiveVisit[] }) {
  const [visits, setVisits] = useState(initial);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let stopped = false;
    const load = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const res = await fetch("/admin/analytics/live", { cache: "no-store" });
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as { visits: LiveVisit[] };
        if (!stopped) {
          setVisits(data.visits);
          setFailed(false);
        }
      } catch {
        if (!stopped) setFailed(true);
      }
    };
    const timer = window.setInterval(load, POLL_MS);
    // Back in view after a while: catch up at once.
    const onVisible = () => void load();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  return (
    <div>
      <div className="flex items-baseline gap-2 px-4 pt-4 sm:px-5" aria-live="polite">
        <span className="relative flex size-2.5" aria-hidden>
          {visits.length > 0 && <span className="bg-live absolute inline-flex size-full animate-ping rounded-full opacity-60" />}
          <span className={visits.length > 0 ? "bg-live relative inline-flex size-2.5 rounded-full" : "bg-muted-foreground/40 relative inline-flex size-2.5 rounded-full"} />
        </span>
        <span className="font-mono text-2xl font-semibold tabular-nums">{visits.length}</span>
        <span className="text-muted-foreground text-sm">
          {visits.length === 1 ? "person on the site" : "people on the site"}
          {failed && " · couldn't refresh, trying again"}
        </span>
      </div>
      {visits.length === 0 ? (
        <p className="text-muted-foreground px-4 pt-2 pb-4 text-sm sm:px-5">Nobody right now. This updates every 15 seconds.</p>
      ) : (
        <ul className="mt-3 divide-y border-t">
          {visits.map((v) => (
            <li key={v.id}>
              <Link
                href={`/admin/analytics/visits/${v.id}`}
                className="hover:bg-muted/40 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-2.5 text-sm transition-colors sm:px-5"
              >
                <span className="min-w-0 truncate font-mono text-xs">{v.currentPath ?? "/"}</span>
                <span className="text-muted-foreground flex flex-wrap items-center gap-x-2 text-xs">
                  <span>
                    {sourceLabel(v.source)}
                    {v.medium !== "direct" && <> · {mediumLabel(v.medium)}</>}
                  </span>
                  <span aria-hidden>·</span>
                  <span>{deviceLabel(v.deviceType)}</span>
                  {v.country && (
                    <>
                      <span aria-hidden>·</span>
                      <span>{countryName(v.country)}</span>
                    </>
                  )}
                  <span aria-hidden>·</span>
                  {/* Relative to the clock: the server's render can be a minute behind. */}
                  <span suppressHydrationWarning>
                    {v.pageviews} {v.pageviews === 1 ? "page" : "pages"}, here for {formatDistanceToNowStrict(new Date(v.startedAt))}
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
