import { lookup as lookupCallback, type LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { statfs } from "node:fs/promises";
import { Agent } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { StorageConfig, StorageProvider } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { decrypt } from "@/lib/crypto";
import { log } from "@/lib/log";
import { DISK_MEDIA_HOSTS, R2_MEDIA_HOSTS } from "@/lib/media-hosts";
import { OWN_STORAGE_ENABLED } from "@/lib/own-storage";

// Media storage. Cue keeps uploads in one of two stores of its own:
// - "disk": Garage, an S3-compatible server on a 100 GB disk attached to
//   Cue's server, served at files.trycue.space (the MEDIA_DISK_* env vars,
//   docs/media-storage.md). New uploads go here.
// - "r2": Cue's Cloudflare R2 bucket (the R2_* env vars). Older uploads live
//   here, and new ones fall back to it while the disk is unreachable or
//   nearly full, or isn't set up at all.
// A workspace could also connect its own bucket (off for everyone, see
// own-storage.ts). All of them are S3 over the same SDK; only the endpoint,
// keys and public URL change. A stored media URL says which store it's in.
//
// Large files never pass through a function: the browser PUTs them straight
// to the bucket with a presigned URL (see presignPut), which is what lifts the
// ~4.5 MB platform cap on request bodies. That needs the bucket's CORS policy
// to allow PUT from the app's origin.

/** Connection settings with the secret in plaintext. Server-only. */
export interface StorageSettings {
  provider: StorageProvider;
  accountId?: string | null;
  jurisdiction?: string | null;
  endpoint?: string | null;
  region: string;
  bucket: string;
  forcePathStyle: boolean;
  accessKeyId: string;
  secretAccessKey: string;
  publicUrl: string;
}

/** Cue's own stores (see the top of this file). */
export type CueStore = "disk" | "r2";

/** A workspace's storage, resolved for one request. */
export interface StorageTarget {
  client: S3Client;
  /**
   * For presigned URLs, when browsers must reach the store at a different
   * address than Cue's server does (the disk: public host vs loopback).
   */
  presignClient?: S3Client;
  bucket: string;
  /** Base URL objects are publicly readable at, no trailing slash. */
  publicUrl: string;
  /** The S3 API endpoint, or null for AWS S3's own. */
  endpoint: string | null;
  /** True for a workspace's own bucket, false for Cue's. */
  custom: boolean;
  /** Which of Cue's stores, when it's one of Cue's. */
  store?: CueStore;
}

export function r2Endpoint(accountId: string, jurisdiction?: string | null) {
  return `https://${accountId}${jurisdiction ? `.${jurisdiction}` : ""}.r2.cloudflarestorage.com`;
}

export function resolveEndpoint(s: StorageSettings): string | null {
  if (s.provider === "R2") return r2Endpoint(s.accountId ?? "", s.jurisdiction);
  return s.endpoint || null;
}

export function makeTarget(
  s: StorageSettings,
  custom = true,
  connectionTimeout = 5_000,
): StorageTarget {
  const endpoint = resolveEndpoint(s);
  // Checked when the settings were saved; repeated here because the
  // public-only agent below only guards https connections.
  if (custom && endpoint && !endpoint.startsWith("https://")) {
    throw new StorageError("The storage endpoint must start with https://");
  }
  return {
    client: new S3Client({
      region: s.provider === "R2" ? "auto" : s.region,
      endpoint: endpoint ?? undefined,
      forcePathStyle: s.provider === "S3" && s.forcePathStyle,
      credentials: {
        accessKeyId: s.accessKeyId,
        secretAccessKey: s.secretAccessKey,
      },
      // Add checksums only where an operation demands one. The SDK default
      // signs a CRC32 of an *empty* body into every presigned PUT URL, which
      // AWS S3, Backblaze B2 and others then reject against the real upload.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      // A store that doesn't answer fails the call: without these the SDK
      // waits for ever. The SDK tries each call up to three times.
      requestHandler: {
        connectionTimeout,
        requestTimeout: 30_000,
        throwOnRequestTimeout: true,
        // A workspace's own endpoint is untrusted: only public addresses.
        ...(custom && { httpsAgent: publicOnlyAgent() }),
      },
    }),
    bucket: s.bucket,
    publicUrl: s.publicUrl.replace(/\/+$/, ""),
    endpoint,
    custom,
  };
}

let _r2: StorageTarget | null = null;

/** Cue's Cloudflare R2 bucket. Email images always go here. */
export function r2Storage(): StorageTarget {
  _r2 ??= {
    ...makeTarget(
      {
        provider: "R2",
        accountId: process.env.R2_ACCOUNT_ID ?? "",
        region: "auto",
        bucket: process.env.R2_BUCKET ?? "",
        forcePathStyle: false,
        accessKeyId: process.env.R2_ACCESS_KEY_ID ?? "",
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? "",
        publicUrl: process.env.R2_PUBLIC_URL ?? "",
      },
      false,
    ),
    store: "r2",
  };
  return _r2;
}

let _disk: StorageTarget | null | undefined;

/**
 * Cue's server disk, or null when this server doesn't have one set up.
 * Cue's server talks to it over MEDIA_DISK_INTERNAL_ENDPOINT (loopback, when
 * set); browsers upload to MEDIA_DISK_ENDPOINT, the public address.
 */
export function diskStorage(): StorageTarget | null {
  if (_disk !== undefined) return _disk;
  const env = process.env;
  const endpoint = env.MEDIA_DISK_ENDPOINT;
  const bucket = env.MEDIA_DISK_BUCKET;
  const accessKeyId = env.MEDIA_DISK_ACCESS_KEY_ID;
  const secretAccessKey = env.MEDIA_DISK_SECRET_ACCESS_KEY;
  const publicUrl = env.MEDIA_DISK_PUBLIC_URL;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey || !publicUrl) return (_disk = null);
  const at = (url: string) =>
    makeTarget(
      {
        provider: "S3",
        endpoint: url,
        region: env.MEDIA_DISK_REGION || "garage",
        bucket,
        forcePathStyle: true,
        accessKeyId,
        secretAccessKey,
        publicUrl,
      },
      false,
      // It's on this server: when it's down, know soon and fall back to R2.
      3_000,
    );
  const outside = at(endpoint);
  const inside = env.MEDIA_DISK_INTERNAL_ENDPOINT ? at(env.MEDIA_DISK_INTERNAL_ENDPOINT) : outside;
  _disk = { ...inside, presignClient: outside.client, store: "disk" };
  return _disk;
}

/** One of Cue's stores, or null when it isn't set up on this server. */
export function cueStorage(store: CueStore): StorageTarget | null {
  return store === "disk" ? diskStorage() : r2Storage();
}

/** New uploads stop going to the disk when less than this is free. */
const DISK_MIN_FREE_BYTES = Number(process.env.MEDIA_DISK_MIN_FREE_GB || 15) * 1024 ** 3;
/** How long one disk check is trusted. */
const DISK_CHECK_MS = 30_000;

export interface DiskCheck {
  ok: boolean;
  /** Why it isn't taking uploads; null when it is. */
  problem: string | null;
  freeBytes: number | null;
  totalBytes: number | null;
  minFreeBytes: number;
}

async function checkDisk(t: StorageTarget): Promise<DiskCheck> {
  const result: DiskCheck = { ok: false, problem: null, freeBytes: null, totalBytes: null, minFreeBytes: DISK_MIN_FREE_BYTES };
  try {
    await t.client.send(new HeadBucketCommand({ Bucket: t.bucket }), {
      abortSignal: AbortSignal.timeout(3_000),
    });
  } catch (e) {
    log.error("storage", "media disk unreachable, uploads go to R2", { err: e });
    return { ...result, problem: "Not responding" };
  }
  // The disk's mount point (MEDIA_DISK_PATH), when it's on this server.
  const path = process.env.MEDIA_DISK_PATH;
  if (path) {
    try {
      const fs = await statfs(path);
      result.freeBytes = fs.bavail * fs.bsize;
      result.totalBytes = fs.blocks * fs.bsize;
    } catch (e) {
      log.error("storage", "can't read the media disk's free space", { err: e });
      return { ...result, problem: "Free space unreadable" };
    }
    if (result.freeBytes < DISK_MIN_FREE_BYTES) {
      log.warn("storage", "media disk nearly full, uploads go to R2");
      return { ...result, problem: "Nearly full" };
    }
  }
  return { ...result, ok: true };
}

let _diskCheck: { at: number; result: Promise<DiskCheck> } | null = null;

/** Whether the disk is taking uploads, checked at most every 30 seconds. */
export function diskStatus(): Promise<DiskCheck> | null {
  const disk = diskStorage();
  if (!disk) return null;
  if (!_diskCheck || Date.now() - _diskCheck.at > DISK_CHECK_MS) {
    _diskCheck = { at: Date.now(), result: checkDisk(disk) };
  }
  return _diskCheck.result;
}

/** Where a new upload goes: the disk while it's up and has room, else R2. */
export async function uploadStorage(): Promise<StorageTarget> {
  const disk = diskStorage();
  const status = diskStatus();
  if (disk && status && (await status).ok) return disk;
  return r2Storage();
}

/** Cloudflare's free R2 storage (R2_FREE_TIER_GB, default 10). Past it, Cloudflare bills the extra. */
const R2_FREE_TIER_BYTES = Number(process.env.R2_FREE_TIER_GB || 10) * 1024 ** 3;
/** How long one count of the R2 bucket is trusted. Each count lists the bucket (Class A operations). */
const R2_USAGE_MS = 10 * 60_000;
/** After a failed count, try again sooner. */
const R2_USAGE_RETRY_MS = 60_000;

export type R2Usage =
  | { ok: true; bucket: string; bytes: number; files: number; freeTierBytes: number }
  | { ok: false };

async function countR2(): Promise<R2Usage> {
  const t = r2Storage();
  const signal = AbortSignal.timeout(20_000);
  let bytes = 0;
  let files = 0;
  let token: string | undefined;
  try {
    do {
      const page = await t.client.send(
        new ListObjectsV2Command({ Bucket: t.bucket, ContinuationToken: token }),
        { abortSignal: signal },
      );
      for (const o of page.Contents ?? []) {
        files++;
        bytes += o.Size ?? 0;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  } catch (e) {
    log.error("storage", "can't list R2 to measure it", { err: e });
    return { ok: false };
  }
  return { ok: true, bucket: t.bucket, bytes, files, freeTierBytes: R2_FREE_TIER_BYTES };
}

let _r2Usage: { until: number; result: Promise<R2Usage> } | null = null;

/**
 * Everything in Cue's R2 bucket (posts, email images, leftovers), counted at
 * most every 10 minutes. Null when R2 isn't set up on this server.
 */
export function r2Usage(): Promise<R2Usage> | null {
  if (!process.env.R2_ACCOUNT_ID || !process.env.R2_BUCKET) return null;
  if (!_r2Usage || Date.now() > _r2Usage.until) {
    const entry = { until: Date.now() + R2_USAGE_MS, result: countR2() };
    void entry.result.then((u) => {
      if (!u.ok) entry.until = Date.now() + R2_USAGE_RETRY_MS;
    });
    _r2Usage = entry;
  }
  return _r2Usage.result;
}

export function settingsFromConfig(cfg: StorageConfig): StorageSettings {
  return { ...cfg, secretAccessKey: decrypt(cfg.secretAccessKey) };
}

/**
 * Where this workspace's uploads go: its own bucket, else Cue's (see
 * uploadStorage). A platform admin switching "Own storage" off sends uploads
 * back to Cue's.
 */
export async function getWorkspaceStorage(
  workspaceId: string,
): Promise<StorageTarget> {
  const cfg = await prisma.storageConfig.findUnique({
    where: { workspaceId },
    include: { workspace: { select: { disabledFeatures: true } } },
  });
  if (!OWN_STORAGE_ENABLED || !cfg || cfg.workspace.disabledFeatures.includes("custom_storage")) {
    return uploadStorage();
  }
  return makeTarget(settingsFromConfig(cfg));
}

const trimBase = (url: string | undefined) => url?.replace(/\/+$/, "") || undefined;

/**
 * Every base URL one of Cue's stores has been served from: its current
 * public URL plus the known hosts. Stored media URLs are absolute, so older
 * rows can carry an older host.
 */
export function storeBases(store: CueStore): string[] {
  const [current, hosts] =
    store === "disk"
      ? [process.env.MEDIA_DISK_PUBLIC_URL, DISK_MEDIA_HOSTS]
      : [process.env.R2_PUBLIC_URL, R2_MEDIA_HOSTS];
  return [
    ...new Set(
      [trimBase(current), ...hosts.map((h) => `https://${h}`)].filter((b): b is string => !!b),
    ),
  ];
}

/** Every base URL any of Cue's stores serves from. */
export function cueMediaBases(): string[] {
  return [...storeBases("disk"), ...storeBases("r2")];
}

/** Which of Cue's stores the URL is in, and the object's key; null if neither. */
export function cueMediaLocation(url: string): { store: CueStore; key: string } | null {
  for (const store of ["disk", "r2"] as const) {
    for (const base of storeBases(store)) {
      if (url.startsWith(`${base}/`)) {
        return { store, key: decodeURIComponent(url.slice(base.length + 1)) };
      }
    }
  }
  return null;
}

/** The object key, when the URL is in one of Cue's stores; otherwise null. */
export function cueMediaKey(url: string): string | null {
  return cueMediaLocation(url)?.key ?? null;
}

export function objectUrl(target: StorageTarget, key: string): string {
  return `${target.publicUrl}/${key}`;
}

/**
 * A short-lived URL the browser can PUT one object to. Content-Type is
 * signed: the upload must send exactly `contentType`, so a file presigned as
 * an image can't be stored (and then served publicly) as an HTML page. With
 * `contentLength`, the length is signed too: the upload must be exactly the
 * size that was declared (and checked against the plan), or the bucket
 * refuses it.
 */
export function presignPut(
  target: StorageTarget,
  key: string,
  contentType: string,
  expiresIn = 300,
  contentLength?: number,
): Promise<string> {
  return getSignedUrl(
    target.presignClient ?? target.client,
    new PutObjectCommand({
      Bucket: target.bucket,
      Key: key,
      ContentType: contentType,
      ContentLength: contentLength,
    }),
    {
      expiresIn,
      signableHeaders: new Set(
        contentLength === undefined ? ["content-type"] : ["content-type", "content-length"],
      ),
    },
  );
}

/** For all the SDK's tries of an upload together. The client's own limits stop at the first bytes of an answer. */
const PUT_TIMEOUT_MS = 100_000;

/** Server-side upload. Returns the object's public URL. */
export async function putObject(
  target: StorageTarget,
  key: string,
  body: Buffer | Uint8Array | string,
  contentType: string,
): Promise<string> {
  if (target.custom) await assertPublicHost(target.endpoint);
  await target.client.send(
    new PutObjectCommand({
      Bucket: target.bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
    { abortSignal: AbortSignal.timeout(PUT_TIMEOUT_MS) },
  );
  return objectUrl(target, key);
}

/** For all the SDK's tries of a delete together. */
const DELETE_TIMEOUT_MS = 20_000;

export async function deleteObject(target: StorageTarget, key: string) {
  if (target.custom) await assertPublicHost(target.endpoint);
  await target.client.send(
    new DeleteObjectCommand({ Bucket: target.bucket, Key: key }),
    { abortSignal: AbortSignal.timeout(DELETE_TIMEOUT_MS) },
  );
}

/**
 * Batch delete, 100 keys per request: a store that takes its time gets through
 * those within the limit. Throws with the files that the store couldn't
 * delete, which it says in an answer that is a success otherwise.
 */
export async function deleteObjects(target: StorageTarget, keys: string[]) {
  if (keys.length === 0) return;
  if (target.custom) await assertPublicHost(target.endpoint);
  const left: string[] = [];
  for (let i = 0; i < keys.length; i += 100) {
    const { Errors } = await target.client.send(
      new DeleteObjectsCommand({
        Bucket: target.bucket,
        Delete: { Objects: keys.slice(i, i + 100).map((Key) => ({ Key })) },
      }),
      { abortSignal: AbortSignal.timeout(DELETE_TIMEOUT_MS) },
    );
    for (const e of Errors ?? []) left.push(`${e.Key} (${e.Code})`);
  }
  if (left.length) throw new Error(`Not deleted: ${left.join(", ")}`);
}

/**
 * Deletes each key with its own DeleteObject call, a few at a time. Slower
 * than one batch call, but every S3-compatible store supports it (not all
 * implement batch delete), and it's the call the storage test already proves
 * against a connected bucket. A key that's already gone counts as deleted.
 * Returns the keys that couldn't be deleted, with the reason.
 */
export async function deleteEach(
  target: StorageTarget,
  keys: string[],
  concurrency = 8,
): Promise<{ key: string; error: string }[]> {
  if (keys.length === 0) return [];
  if (target.custom) await assertPublicHost(target.endpoint);
  const failed: { key: string; error: string }[] = [];
  for (let i = 0; i < keys.length; i += concurrency) {
    await Promise.all(
      keys.slice(i, i + concurrency).map(async (key) => {
        try {
          await target.client.send(new DeleteObjectCommand({ Bucket: target.bucket, Key: key }), {
            abortSignal: AbortSignal.timeout(DELETE_TIMEOUT_MS),
          });
        } catch (e) {
          const err = e as { name?: string; message?: string };
          failed.push({ key, error: `${err.name ?? "Error"}: ${err.message ?? "not deleted"}` });
        }
      }),
    );
  }
  return failed;
}

// ---------------------------------------------------------------------------
// Network safety for user-supplied endpoints
// ---------------------------------------------------------------------------

// Anyone can sign up and create a workspace, so a workspace's endpoint and
// public URL are untrusted: without these checks they could point Cue's
// servers at internal addresses (cloud metadata, the database, localhost).

/** A message safe to show the user, for an input or connection problem. */
export class StorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageError";
  }
}

function isPrivateIPv4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 || // "this" network
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, incl. cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    a >= 224 // multicast and reserved
  );
}

/** True for anything that isn't a public unicast address. */
export function isPrivateAddress(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(v) === 4) return isPrivateIPv4(v);
  if (isIP(v) === 6) {
    // Allow only global unicast (2000::/3), minus 6to4, which can wrap a
    // private IPv4. That rules out loopback, link-local, unique-local,
    // multicast and every IPv4-mapped or NAT64 form in one test.
    return !/^[23][0-9a-f]{0,3}:/.test(v) || v.startsWith("2002:");
  }
  return true;
}

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".lan"];

/**
 * Validates a user-supplied https URL without touching the network: https
 * only, no credentials or query, and not an obviously internal host.
 */
export function checkPublicHttpsUrl(raw: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new StorageError(`${label} isn't a valid URL.`);
  }
  if (url.protocol !== "https:") {
    throw new StorageError(`${label} must start with https://`);
  }
  if (url.username || url.password) {
    throw new StorageError(`${label} can't contain a username or password.`);
  }
  if (url.search || url.hash) {
    throw new StorageError(`${label} can't contain "?" or "#".`);
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const blocked = isIP(host)
    ? isPrivateAddress(host)
    : !host.includes(".") ||
      host === "localhost" ||
      BLOCKED_SUFFIXES.some((s) => host.endsWith(s));
  if (blocked) {
    throw new StorageError(`${label} must be a public internet address.`);
  }
  return url;
}

/**
 * dns.lookup that refuses private addresses. Used as the connection's own
 * lookup, so the check covers the exact host the SDK connects to (with
 * virtual-hosted addressing that's bucket.endpoint, not just the endpoint)
 * and leaves no gap for DNS rebinding between a check and the connect.
 */
const publicOnlyLookup = ((
  hostname: string,
  options: { all?: boolean },
  callback: (
    err: Error | null,
    address?: string | LookupAddress[],
    family?: number,
  ) => void,
) => {
  lookupCallback(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) {
      return callback(
        new StorageError(`${hostname} points to a private network address.`),
      );
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}) as LookupFunction;

let _agent: Agent | null = null;
/** HTTPS agent for anything a workspace pointed us at. */
export function publicOnlyAgent(): Agent {
  _agent ??= new Agent({ keepAlive: true, lookup: publicOnlyLookup });
  return _agent;
}

/**
 * Resolves the URL's host and refuses if any address is private. The agent
 * above is what enforces this on every connection; checking first just gives
 * the user a clear message instead of a socket error. Null means AWS S3.
 */
export async function assertPublicHost(url: string | null): Promise<void> {
  if (!url) return;
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (isPrivateAddress(host)) {
      throw new StorageError(`${host} is not a public internet address.`);
    }
    return;
  }
  let addresses: { address: string }[];
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    throw new StorageError(`Couldn't find ${host}. Check the address.`);
  }
  if (addresses.some((a) => isPrivateAddress(a.address))) {
    throw new StorageError(`${host} points to a private network address.`);
  }
}
