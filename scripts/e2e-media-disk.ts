/*
 * Cue's server disk (Garage at files.trycue.space), end to end through Cue's
 * own code: where uploads go, the presigned upload, public reads, the size
 * check, plan usage, deleting unused files, the video retention job, and the
 * switch to R2 when the disk is down or nearly full.
 *
 * LOCAL ONLY. It refuses any database that isn't local with "test" in its
 * name. It does write to the real disk, through a throwaway key, and deletes
 * everything it uploads again. See docs/media-storage.md, "Testing":
 *   ssh -N -L 13900:127.0.0.1:3900 ubuntu@<server>          (the disk's S3 API)
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:<port>/<db with "test"> \
 *   MEDIA_DISK_ENDPOINT=https://files.trycue.space MEDIA_DISK_PUBLIC_URL=https://files.trycue.space \
 *   MEDIA_DISK_INTERNAL_ENDPOINT=http://127.0.0.1:13900 MEDIA_DISK_BUCKET=cue-media \
 *   MEDIA_DISK_ACCESS_KEY_ID=<test key> MEDIA_DISK_SECRET_ACCESS_KEY=<its secret> \
 *   pnpm tsx scripts/e2e-media-disk.ts
 * `... e2e-media-disk.ts where` only prints where a new upload would go (used
 * by the fallback checks, which rerun it with a broken disk configuration).
 */
import { execFileSync } from "child_process";
import { randomBytes } from "crypto";
import { prisma } from "@/lib/prisma";
import { assertWorkspaceMedia, measureMedia, presignMediaUpload, removeUnusedMedia } from "@/lib/media";
import { runMediaRetention } from "@/lib/media-retention";
import { getWorkspaceUsage } from "@/lib/plans";
import { cueMediaLocation, deleteEach, diskStatus, uploadStorage, type StorageTarget } from "@/lib/storage";

let failures = 0;
function check(name: string, cond: boolean, extra?: unknown) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond || extra === undefined ? "" : "  " + JSON.stringify(extra)}`);
  if (!cond) failures++;
}

const TAG = "disk-e2e";
const uploaded: string[] = [];

async function cleanup() {
  await prisma.post.deleteMany({ where: { client: { workspace: { name: { startsWith: TAG } } } } });
  await prisma.client.deleteMany({ where: { workspace: { name: { startsWith: TAG } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: TAG } } });
  await prisma.workspace.deleteMany({ where: { name: { startsWith: TAG } } });
  // Anything a failed run left behind on the disk.
  const target = await uploadStorage();
  if (target.store === "disk" && uploaded.length) await deleteEach(target, uploaded.map((u) => cueMediaLocation(u)!.key));
}

/** Uploads through presign, like the composer: returns the media item. */
async function upload(workspaceId: string, name: string, type: string, bytes: Buffer) {
  const p = await presignMediaUpload(workspaceId, { filename: name, contentType: type, size: bytes.length });
  uploaded.push(p.url);
  const put = await fetch(p.uploadUrl, { method: "PUT", headers: { "Content-Type": p.contentType }, body: new Uint8Array(bytes) });
  return { p, put };
}

const get = (url: string) => fetch(url, { cache: "no-store" });

async function main() {
  await cleanup();
  const ws = await prisma.workspace.create({ data: { name: `${TAG} ws`, plan: "PRO" } });
  const client = await prisma.client.create({ data: { name: `${TAG} client`, workspaceId: ws.id } });
  const user = await prisma.user.create({ data: { email: `${TAG}@example.com`, workspaceId: ws.id } });

  // 1. Where uploads go
  const target: StorageTarget = await uploadStorage();
  check("new uploads go to the disk", target.store === "disk", { store: target.store, problem: (await diskStatus())?.problem });

  // 2. Presigned upload, then a public read
  const video = randomBytes(3 * 1024 * 1024 + 17);
  const { p, put } = await upload(ws.id, "clip.mp4", "video/mp4", video);
  const up = new URL(p.uploadUrl);
  check("upload URL is the public host, path style", up.host === "files.trycue.space" && up.pathname.startsWith("/cue-media/posts/"), up.origin + up.pathname);
  check("public URL is files.trycue.space/posts/<uuid>.mp4", /^https:\/\/files\.trycue\.space\/posts\/[0-9a-f-]{36}\.mp4$/.test(p.url), p.url);
  check("presigned PUT accepted", put.status === 200, put.status);
  const res = await get(p.url);
  const body = Buffer.from(await res.arrayBuffer());
  check("public GET returns the same bytes", res.status === 200 && body.equals(video), res.status);
  check("served as video/mp4, cached for good", res.headers.get("content-type") === "video/mp4" && /immutable/.test(res.headers.get("cache-control") ?? ""));
  const range = await fetch(p.url, { headers: { Range: "bytes=10-19" } });
  check("range request (video seeking)", range.status === 206 && (await range.arrayBuffer()).byteLength === 10, range.status);

  // 3. Accepted as this workspace's media; measured from the disk, not the caller
  let accepted = true;
  await assertWorkspaceMedia(ws.id, [{ url: p.url, storageKey: p.storageKey }]).catch(() => (accepted = false));
  check("assertWorkspaceMedia accepts a disk URL", accepted);
  const [measured] = (await measureMedia([{ url: p.url, sizeBytes: 1 }]))!;
  check("measureMedia reads the real size from the disk", measured.sizeBytes === video.length, measured.sizeBytes);

  // 4. Plan usage counts it
  const before = (await getWorkspaceUsage(ws.id)).storageBytes;
  const draft = () =>
    prisma.post.create({
      data: {
        clientId: client.id,
        authorId: user.id,
        body: TAG,
        media: { create: { url: p.url, storageKey: p.storageKey, type: "VIDEO", sizeBytes: video.length } },
      },
    });
  const a = await draft();
  const b = await draft(); // a duplicate shares the file
  const after = (await getWorkspaceUsage(ws.id)).storageBytes;
  check("plan usage counts the disk file", after - before === 2 * video.length, { before, after });

  // 5. Deleting posts: the file goes only when no post uses it
  await prisma.post.delete({ where: { id: a.id } });
  await removeUnusedMedia([p.url]);
  check("file kept while another post uses it", (await get(p.url)).status === 200);
  await prisma.post.delete({ where: { id: b.id } });
  await removeUnusedMedia([p.url]);
  check("file deleted once no post uses it", (await get(p.url)).status === 404);

  // 6. Video retention deletes a published video from the disk after 7 days
  const v2 = await upload(ws.id, "old.mp4", "video/mp4", randomBytes(200_000));
  check("second upload accepted", v2.put.status === 200, v2.put.status);
  // Live 8 days ago (no targets, so the post's own updatedAt is when it went live).
  const live = await prisma.post.create({
    data: {
      clientId: client.id,
      authorId: user.id,
      body: TAG,
      status: "PUBLISHED",
      media: { create: { url: v2.p.url, storageKey: v2.p.storageKey, type: "VIDEO", sizeBytes: 200_000 } },
    },
  });
  await prisma.$executeRaw`UPDATE "Post" SET "updatedAt" = (now() AT TIME ZONE 'UTC') - interval '8 days' WHERE id = ${live.id}`;
  const ret = await runMediaRetention({ limit: 50 });
  const row = await prisma.mediaAsset.findFirst({ where: { storageKey: v2.p.storageKey } });
  check("retention removed it", ret.removed === 1 && !!row?.removedAt, { ret, removalError: row?.removalError });
  check("retention deleted it from the disk", (await get(v2.p.url)).status === 404);

  // 7. Fallback to R2: the disk not answering, or nearly full
  const where = (env: Record<string, string>) => {
    const t0 = Date.now();
    const out = execFileSync(process.execPath, [...process.execArgv, process.argv[1], "where"], {
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    return { ...(JSON.parse(out.trim().split("\n").pop()!) as { store: string; problem: string | null }), ms: Date.now() - t0 };
  };
  const down = where({ MEDIA_DISK_INTERNAL_ENDPOINT: "http://127.0.0.1:9" });
  check("disk down: uploads go to R2", down.store === "r2" && down.problem === "Not responding", down);
  const full = where({ MEDIA_DISK_PATH: process.cwd(), MEDIA_DISK_MIN_FREE_GB: "1000000" });
  check("disk nearly full: uploads go to R2", full.store === "r2" && full.problem === "Nearly full", full);
  const unset = where({ MEDIA_DISK_BUCKET: "" });
  check("no disk set up: uploads go to R2", unset.store === "r2", unset);
}

if (process.argv[2] === "where") {
  void (async () => {
    const t = await uploadStorage();
    console.log(JSON.stringify({ store: t.store, problem: (await diskStatus())?.problem ?? null }));
  })();
} else {
  const DB = process.env.DATABASE_URL ?? "";
  if (!/@(127\.0\.0\.1|localhost)[:/]/.test(DB) || !/test/.test(DB.split("/").pop() ?? "")) {
    throw new Error("Refusing: needs a local test database (see the top of this file).");
  }
  void main()
    .catch((e) => {
      console.error(e);
      failures++;
    })
    .finally(async () => {
      await cleanup().catch(() => {});
      await prisma.$disconnect();
      console.log(failures ? `\n${failures} FAILED` : "\nall passed");
      process.exit(failures ? 1 : 0);
    });
}
