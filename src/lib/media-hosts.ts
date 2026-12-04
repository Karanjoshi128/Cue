// Hosts Cue's own media is served from. next/image may fetch and resize these
// (next.config.ts reads the list). Only Cue's own hosts: a wildcard would turn
// the deployment into an open image-resizing proxy for the whole internet,
// billed to us.

/** Cue's Cloudflare R2 bucket: the r2.dev development host, then its custom domain. */
export const R2_MEDIA_HOSTS = [
  "pub-38504d71563d474a94538ff712ce61c6.r2.dev",
  "media.trycue.space",
];

/** Cue's own server disk (Garage on cue-prod-01, see docs/media-storage.md). */
export const DISK_MEDIA_HOSTS = ["files.trycue.space"];

export const OPTIMIZED_MEDIA_HOSTS = [...R2_MEDIA_HOSTS, ...DISK_MEDIA_HOSTS];

/**
 * Whether next/image can optimize this src. Media in a workspace's own bucket
 * can live on any host, so it must render with `unoptimized` (served as-is),
 * or next/image refuses the unlisted host outright.
 */
export function canOptimizeMedia(src: string): boolean {
  try {
    const url = new URL(src);
    return url.protocol === "https:" && OPTIMIZED_MEDIA_HOSTS.includes(url.hostname);
  } catch {
    return true; // a relative path is local, always fine
  }
}
