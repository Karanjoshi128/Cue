"use client";

import { useLayoutEffect } from "react";
import { usePathname } from "next/navigation";
import Script from "next/script";

const MEASUREMENT_ID = "G-DV7SSQK40K";

const PUBLIC_PAGES = new Set([
  "/",
  "/help",
  "/contact",
  "/privacy",
  "/terms",
  "/refund-policy",
  "/shipping-policy",
  "/data-deletion",
]);

export function GoogleAnalytics() {
  const pathname = usePathname();
  const measurePage = PUBLIC_PAGES.has(pathname) || pathname.startsWith("/help/");

  useLayoutEffect(() => {
    // Scripts persist across client navigation. Keep measurement off outside
    // public pages, even if a visitor has already loaded the tag.
    Object.assign(window, { [`ga-disable-${MEASUREMENT_ID}`]: !measurePage });
  }, [measurePage]);

  if (!measurePage) return null;

  return (
    <>
      <Script src={`https://www.googletagmanager.com/gtag/js?id=${MEASUREMENT_ID}`} />
      <Script id="cue-google-analytics">
        {`
          window.dataLayer = window.dataLayer || [];
          function gtag(){window.dataLayer.push(arguments);}
          gtag('js', new Date());
          gtag('config', '${MEASUREMENT_ID}', {
            allow_google_signals: false,
            allow_ad_personalization_signals: false
          });
        `}
      </Script>
    </>
  );
}
