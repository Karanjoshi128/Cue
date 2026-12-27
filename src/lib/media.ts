import { ApiError } from "@/lib/api";
import { after } from "next/server";
import { HeadObjectCommand } from "@aws-sdk/client-s3";
import { prisma } from "@/lib/prisma";
import {
  cueMediaBases,
  cueMediaKey,
  cueMediaLocation,
  cueStorage,
  deleteObjects,
  getWorkspaceStorage,
  objectUrl,
  presignPut,
  type CueStore,
} from "@/lib/storage";
import { limitProblem } from "@/lib/plans";
import { VIDEO_RETENTION_DAYS } from "@/lib/media-retention";
import { log } from "@/lib/log";

// Ceiling so a presigned URL can't be used to dump arbitrarily large objects.
// Also the most the publisher will download when a post goes live.
export const MAX_BYTES = 512 * 1024 * 1024; // 512 MB

/** The shape of every key presign hands out: posts/<uuid>.<ext>. */
export const MEDIA_KEY = /^posts\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,10}$/i;

// What can be uploaded, by MIME type, and the extension each is stored under.
// The bucket is public and serves a file with the type it was uploaded as, so
// anything else (HTML, SVG, scripts) would be a web page hosted under Cue's
// name. The type is signed into the upload URL, so the bytes can't arrive
// labelled as something else.
const UPLOAD_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/avif": "avif",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "video/x-m4v": "m4v",
  "video/x-msvideo": "avi",
  "video/x-matroska": "mkv",
  "video/mpeg": "mpeg",
  "application/pdf": "pdf",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
};

// For a file the browser couldn't type (some send "" for .pptx or .docx).
const TYPE_BY_EXTENSION: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(UPLOAD_TYPES)
      .filter(([mime]) => mime !== "image/jpg")
      .map(([mime, ext]) => [ext, mime]),
  ),
  jpeg: "image/jpeg",
};

/**
 * The MIME type, stored extension and post media type for an upload, or a
 * 400 if the file isn't an image, video or supported document.
 */
export function uploadType(
  filename: string,
  contentType: unknown,
): { mime: string; ext: string; type: "IMAGE" | "VIDEO" | "DOCUMENT" } {
  const declared =
    typeof contentType === "string" ? contentType.split(";")[0].trim().toLowerCase() : "";
  const fromName = TYPE_BY_EXTENSION[filename.split(".").pop()?.toLowerCase() ?? ""];
  const mime = UPLOAD_TYPES[declared]
    ? declared
    : !declared || declared === "application/octet-stream"
      ? fromName
      : undefined;
  if (!mime) {
    throw new ApiError(
      400,
      "That file type isn't supported. Upload an image, a video, or a PDF, Word or PowerPoint file.",
    );
  }
  const type = mime.startsWith("video/") ? "VIDEO" : mime.startsWith("image/") ? "IMAGE" : "DOCUMENT";
  return { mime, ext: UPLOAD_TYPES[mime], type };
}

export interface PresignResult {
  uploadUrl: string;
  /** The Content-Type the PUT to uploadUrl must send; it's signed in. */
  contentType: string;
  storageKey: string;
  url: string;
  type: "IMAGE" | "VIDEO" | "DOCUMENT";
  title?: string;
  /** Pass back in the post's media item, so it counts toward storage. */
  sizeBytes: number;
}

/**
 * Issues a short-lived presigned PUT so a client can upload directly to the
 * workspace's storage: its own bucket if an admin connected one, otherwise
 * Cue's (its server disk, or R2 while the disk can't take it). The bytes never
 * pass through a function, which is what lifts the ~4.5 MB platform cap on
 * request bodies (see src/lib/storage.ts).
 *
 * Shared by the cookie-session route (/api/upload/presign) and the API route
 * (/api/v1/media/presign) so both return an identical response. Callers do
 * their own authentication first.
 *
 * The object key is generated here, never taken from the caller, so nobody can
 * target or overwrite an existing object.
 */
export async function presignMediaUpload(
  workspaceId: string,
  body: unknown,
): Promise<PresignResult> {
  const { filename, contentType, size } = (body ?? {}) as {
    filename?: unknown;
    contentType?: unknown;
    size?: unknown;
  };
  if (typeof filename !== "string" || !filename || typeof size !== "number") {
    throw new ApiError(400, "filename and size are required");
  }
  if (filename.length > 255) throw new ApiError(400, "filename is too long");
  if (size <= 0) throw new ApiError(400, "File is empty");
  if (size > MAX_BYTES) {
    throw new ApiError(
      400,
      `File is too large (max ${MAX_BYTES / 1024 / 1024} MB).`,
    );
  }

  const { mime, ext, type } = uploadType(filename, contentType);
  const key = `posts/${crypto.randomUUID()}.${ext}`;
  const isDoc = type === "DOCUMENT";

  const storage = await getWorkspaceStorage(workspaceId);
  // Plans cap what's kept in Cue's bucket; a workspace's own bucket is theirs.
  if (!storage.custom) {
    const overLimit = await limitProblem(workspaceId, "storageBytes", size);
    if (overLimit) throw new ApiError(403, overLimit);
  }
  return {
    // The declared size and type are signed in, so they're also exactly what
    // gets stored: the PUT must send this Content-Type.
    uploadUrl: await presignPut(storage, key, mime, 300, size),
    contentType: mime,
    storageKey: key,
    url: objectUrl(storage, key),
    type,
    // Original filename - LinkedIn requires a title for document posts.
    title: isDoc ? filename.slice(0, 255) : undefined,
    sizeBytes: size,
  };
}

/**
 * Refuses media that isn't this workspace's own upload: the key presign
 * generated, at the public URL of the workspace's storage or Cue's bucket.
 * The URL is what Cue's servers download when the post goes live and what
 * teammates' browsers load in previews, so it can't be the caller's choice.
 */
export async function assertWorkspaceMedia(
  workspaceId: string,
  items: { url: string; storageKey: string }[] | undefined,
): Promise<void> {
  if (!items?.length) return;
  // A video deleted by retention: its URL still looks valid but the file is
  // gone, so the post would fail when it goes out.
  const removed = await prisma.mediaAsset.findFirst({
    where: { storageKey: { in: items.map((m) => m.storageKey) }, removedAt: { not: null } },
    select: { id: true },
  });
  if (removed) {
    throw new ApiError(
      400,
      `A video in this post was deleted from storage ${VIDEO_RETENTION_DAYS} days after it went live. Upload it again.`,
    );
  }
  const storage = await getWorkspaceStorage(workspaceId);
  const bases = new Set([storage.publicUrl, ...cueMediaBases()]);
  for (const m of items) {
    const suffix = `/${m.storageKey}`;
    const base = m.url.endsWith(suffix) ? m.url.slice(0, -suffix.length) : null;
    if (!base || !bases.has(base)) {
      throw new ApiError(
        400,
        "Media must be uploaded through Cue first: send the url and storageKey that media/presign returned.",
      );
    }
  }
}

/**
 * What Cue's storage says about a file, or null: not in Cue's storage, or not
 * uploaded (or gone). Throws when storage doesn't answer.
 */
async function headCueFile(url: string, abortSignal: AbortSignal) {
  const loc = cueMediaLocation(url);
  const cue = loc && cueStorage(loc.store);
  if (!cue) return null;
  try {
    return await cue.client.send(new HeadObjectCommand({ Bucket: cue.bucket, Key: loc.key }), { abortSignal });
  } catch (e) {
    const status = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (status && status < 500 && status !== 429) return null;
    throw e;
  }
}

// Storage gives upload times in whole seconds, and R2's clock isn't this server's.
const CLOCK_SLACK_MS = 2_000;

/**
 * Whether any of a post's files was written again after it was added to the
 * post or, with `approvedAt`, after the approval. An upload link works for a
 * few minutes, so the file behind an address can still change, and an approval
 * covers the file the person saw. A missing file isn't reported: the post can't
 * publish without it either. Throws when storage doesn't answer.
 */
export async function anyFileReplaced(
  files: { url: string; createdAt: Date }[],
  approvedAt?: Date | null,
): Promise<boolean> {
  const signal = AbortSignal.timeout(10_000);
  const replaced = await Promise.all(
    files.map(async ({ url, createdAt }) => {
      const written = (await headCueFile(url, signal))?.LastModified?.getTime();
      if (written === undefined) return false;
      if (written > createdAt.getTime() + CLOCK_SLACK_MS) return true;
      return !!approvedAt && written >= Math.floor(approvedAt.getTime() / 1000) * 1000;
    }),
  );
  return replaced.includes(true);
}

/**
 * The real size of each media item stored in Cue's own storage, read from the
 * store rather than taken from the caller, since it counts toward the plan.
 * Items elsewhere (a workspace's own bucket) keep what they were given. When
 * storage doesn't answer, the post is saved without its files' sizes.
 */
export async function measureMedia<T extends { url: string; sizeBytes?: number }>(
  items: T[] | undefined,
): Promise<T[] | undefined> {
  if (!items?.length) return items;
  const signal = AbortSignal.timeout(10_000);
  return Promise.all(
    items.map(async (m) => {
      if (!cueMediaLocation(m.url)) return m;
      // Nothing there (or a store this server doesn't have): nothing to count.
      return { ...m, sizeBytes: (await headCueFile(m.url, signal).catch(() => null))?.ContentLength ?? undefined };
    }),
  );
}

/**
 * Removes files from Cue's own storage once no post uses them. Call it after
 * deleting posts, with the URLs their media rows had, so the privacy policy's
 * "deleting a post or client removes its media" holds.
 *
 * Media URLs come from the caller (the token API accepts any), so two posts
 * can share a file, and a crafted post must never delete a file another post
 * or workspace still uses: a file goes only when no remaining row points at
 * it. Files in a workspace's own bucket are left to that workspace. Never
 * fails the action it belongs to: the log names the files that may be left.
 */
export async function removeUnusedMedia(urls: string[]): Promise<void> {
  // Each file's store, by key (keys are unique across Cue's stores).
  const storeOf = new Map<string, CueStore>();
  for (const url of urls) {
    const loc = cueMediaLocation(url);
    if (loc) storeOf.set(loc.key, loc.store);
  }
  const keys = [...storeOf.keys()];
  if (!keys.length) return;
  try {
    // One object can be served from more than one host, so match on the key.
    const used = new Set<string | null>();
    for (let i = 0; i < keys.length; i += 200) {
      const rows = await prisma.mediaAsset.findMany({
        where: {
          OR: keys.slice(i, i + 200).map((k) => ({ url: { endsWith: `/${k}` } })),
        },
        select: { url: true },
      });
      for (const r of rows) used.add(cueMediaKey(r.url));
    }
    for (const store of ["disk", "r2"] as const) {
      const unused = keys.filter((k) => storeOf.get(k) === store && !used.has(k));
      if (!unused.length) continue;
      const target = cueStorage(store);
      if (!target) {
        log.error("media", "cleanup: no such store on this server", { store, left: unused.length });
        continue;
      }
      await deleteObjects(target, unused).catch((e) =>
        log.error("media", "cleanup failed, some of these files may be left", { store, files: unused, err: e }),
      );
    }
  } catch (e) {
    log.error("media", "cleanup failed", { err: e });
  }
}

/**
 * removeUnusedMedia once the response has gone out. Deleting files from
 * storage is a round trip per store (R2 took most of the ~0.7 s a post delete
 * used to take), and nobody has to wait for it: the post is already gone.
 * Outside a request (scripts, tests) there is no "after", so it runs now.
 * A restart in between leaves a stray file, which is harmless (see above).
 */
export async function removeUnusedMediaAfterResponse(urls: string[]): Promise<void> {
  if (!urls.length) return;
  try {
    after(() => removeUnusedMedia(urls));
  } catch {
    await removeUnusedMedia(urls);
  }
}
