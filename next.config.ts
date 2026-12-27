import type { NextConfig } from "next";
import { OPTIMIZED_MEDIA_HOSTS } from "./src/lib/media-hosts";

// Sent on every response (see docs/cloudflare-protection.md, section 5).
// Nothing embeds Cue, so no site may frame it: that stops clickjacking of
// the team, API-key and admin pages.
const SECURITY_HEADERS = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Frame-Options", value: "DENY" },
  {
    key: "Permissions-Policy",
    // payment: Razorpay's checkout frame may use the Payment Request API
    // (cards and UPI apps); every other site stays blocked.
    value:
      'camera=(), microphone=(), geolocation=(), payment=(self "https://api.razorpay.com" "https://checkout.razorpay.com"), usb=(), browsing-topics=()',
  },
];

// Files in public/ have no hash in their names, so Next serves them with
// max-age=0 and every visit asked for each one again. They're fresh for a day,
// then served from the browser's copy for up to a week while it checks for a
// new one in the background. Rename a file to change it at once.
const PUBLIC_FILE_CACHE = [
  { key: "Cache-Control", value: "public, max-age=86400, stale-while-revalidate=604800" },
];

const nextConfig: NextConfig = {
  // Isolated verification builds must not replace the running dev server output.
  distDir: process.env.CUE_NEXT_DIST_DIR || ".next",
  experimental: {
    // `next dev` / `next build` remind us when the installed Next.js has a
    // published security advisory (see `next upgrade --agent=security`).
    agentUpgrade: "security",
    // How long a page loaded ahead of a click (the sidebar does this on hover)
    // can be shown as is. The default, 5 minutes, would show a queue that old;
    // 30 seconds keeps statuses current. A change made in Cue clears it anyway,
    // and a list asks at once about posts that were going out (post-watch.ts).
    staleTimes: { static: 30 },
  },
  images: {
    // Only the hosts we actually serve media from (see src/lib/media-hosts.ts),
    // and only their upload folder. The only remote images are uploads:
    // composer thumbnails and the post previews. Uploads in a workspace's own
    // bucket render unoptimized.
    remotePatterns: OPTIMIZED_MEDIA_HOSTS.map((hostname) => ({
      protocol: "https" as const,
      hostname,
      pathname: "/posts/**",
    })),
  },
  // OAuth discovery for the Claude/ChatGPT connector (src/lib/connector).
  // Rewrites rather than an app/.well-known folder, which sends Turbopack's
  // dev server into an endless rebuild.
  async rewrites() {
    return [
      { source: "/.well-known/oauth-protected-resource", destination: "/api/oauth/metadata/resource" },
      { source: "/.well-known/oauth-protected-resource/:path*", destination: "/api/oauth/metadata/resource" },
      { source: "/.well-known/oauth-authorization-server", destination: "/api/oauth/metadata/server" },
      { source: "/.well-known/oauth-authorization-server/:path*", destination: "/api/oauth/metadata/server" },
    ];
  },
  async headers() {
    return [
      { source: "/:path*", headers: SECURITY_HEADERS },
      { source: "/landing/:path*", headers: PUBLIC_FILE_CACHE },
      { source: "/brand/:path*", headers: PUBLIC_FILE_CACHE },
      { source: "/marketing/:path*", headers: PUBLIC_FILE_CACHE },
      { source: "/grain.webp", headers: PUBLIC_FILE_CACHE },
      // public/help holds the guides' screenshots, but /help/<guide> is a page:
      // only the image files.
      { source: "/help/:file([^/]+\\.(?:png|jpe?g|webp|avif))", headers: PUBLIC_FILE_CACHE },
    ];
  },
};

export default nextConfig;
