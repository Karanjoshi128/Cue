/*
 * When a service Cue depends on takes a call and never answers: a platform
 * (renewing access, LinkedIn's uploads), storage, email, or the sign-in
 * service. Cue has to give up by itself, say so, and lose nothing. Also checks
 * that no fetch() in src/ can wait for ever, and no client of the libraries it
 * uses. Against a THROWAWAY local Postgres:
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:55432/cue_test \
 *   TOKEN_ENC_KEY=<64 hex> npx tsx scripts/e2e-timeouts.ts
 * Time limits end 50 times sooner here, so nothing waits long. What people see
 * then, and connecting an account, is in test/browser.py.
 */
import "next/dist/server/node-environment-baseline"; // before any other part of Next
import { createHmac, randomUUID } from "crypto";
import { readdirSync, readFileSync } from "fs";
import { createServer } from "http";
import https from "https";
import type { AddressInfo } from "net";
import { Readable } from "stream";
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";
import { workUnitAsyncStorage } from "next/dist/server/app-render/work-unit-async-storage.external";
import { NextRequest } from "next/server";
import ts from "typescript";
import type { Platform } from "@prisma/client";
import { acceptInvite, createWorkspace } from "@/lib/actions";
import { requirePlatformAdmin } from "@/lib/admin-guard";
import { createApprovalLink, decideOnLink, loadReview, sendReviewCode } from "@/lib/approvals";
import type { ApiError } from "@/lib/api";
import { getCurrentUser, requireUser } from "@/lib/auth";
import { cancelAutoRenew, confirmCheckout, createCheckoutWorkspace, startCheckout, startGuestCheckout } from "@/lib/billing-actions";
import { getCheckoutAccount } from "@/lib/checkout-account";
import { encrypt } from "@/lib/crypto";
import { completeGuestCheckout } from "@/lib/guest-checkout";
import { hashInviteToken, sendInviteEmail } from "@/lib/invites";
import { measureMedia, removeUnusedMedia } from "@/lib/media";
import { reverifyAuth, verifyAuth, type MobileSession } from "@/lib/mobile/auth";
import { MobileError } from "@/lib/mobile/http";
import { connectingUser } from "@/lib/oauth-guard";
import { listPostablePages } from "@/lib/linkedin-pages";
import { linkedinAdapter } from "@/lib/platforms/linkedin";
import { prisma } from "@/lib/prisma";
import { publishDueTargets } from "@/lib/publish";
import { applyPublishingEnhancements } from "@/lib/publishing-enhancements";
import { postDeskReply } from "@/lib/reply-desk/reply";
import { deleteEach, deleteObject, deleteObjects, diskStorage, putObject } from "@/lib/storage";
import { ensureFreshAccessToken, ReconnectRequiredError } from "@/lib/tokens";
import { SignInUnreachable } from "@/components/sign-in-unreachable";
import AppLayout from "@/app/(app)/layout";
import { GET as adminExport } from "@/app/admin/export/[kind]/route";
import AdminLayout from "@/app/admin/layout";
import { GET as leads } from "@/app/api/automations/leads/route";
import { POST as keepalive } from "@/app/api/cron/keepalive/route";
import { POST as presign } from "@/app/api/upload/presign/route";
import { POST as upload } from "@/app/api/upload/route";
import sharePicture from "@/app/b/[slug]/opengraph-image";
import InvitePage from "@/app/invite/[token]/page";
import LockedPage from "@/app/locked/page";
import AuthorizePage from "@/app/oauth/authorize/page";
import OnboardingPage from "@/app/onboarding/page";
import { proxy } from "@/proxy";

let passed = 0;
let failed = 0;
function check(name: string, cond: unknown, extra?: unknown) {
  if (cond) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}`, extra ?? "");
  }
}
/** Why it failed. Without a limit it would wait for ever, so 20 seconds are enough here. */
const problem = (work: Promise<unknown>) =>
  Promise.race([
    work.then(() => "it went through", (e: Error) => `${e.name}: ${e.message}`),
    new Promise<string>((done) => realTimer(() => done("still waiting"), 20_000)),
  ]);
let logged: string[] = [];
console.error = (...what) => void logged.push(what.join(" "));
console.warn = () => {};

// ------------------------------------------------------------ time
let faster = 50;
const sooner = (ms: number) => (ms >= 1_000 ? Math.ceil(ms / faster) : ms);
const limits: number[] = [];
const realLimit = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = (ms) => (limits.push(ms), realLimit(sooner(ms)));
const realTimer = globalThis.setTimeout;
globalThis.setTimeout = ((run: () => void, ms = 0, ...args: []) => realTimer(run, sooner(ms), ...args)) as typeof setTimeout;
setInterval(() => {}, 60_000); // a time limit alone doesn't keep Node running
const realNow = Date.now;
/** Runs `work` with a clock that is ahead as well, for code that counts the time itself. Resolves to how many seconds passed on it. */
async function withFastClock(work: () => Promise<unknown>) {
  const start = realNow();
  Date.now = () => start + (realNow() - start) * 50;
  try {
    await work();
    return (Date.now() - start) / 1000;
  } finally {
    Date.now = realNow;
  }
}

// ------------------------------------------------------------ services
type Answer = (url: string, init?: RequestInit) => Response | Promise<Response>;
const waitForEver = new Set<string>(); // calls without a limit
const silence: Answer = (url, init) =>
  new Promise((_, reject) => {
    if (init?.signal) return init.signal.addEventListener("abort", () => reject(init.signal!.reason));
    waitForEver.add(url);
    reject(new Error("no limit"));
  });
let answer: Answer = silence;
let calls: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (String(input).startsWith("data:")) return realFetch(input, init); // the picture library reads itself this way
  calls.push(String(input));
  return answer(String(input), init);
}) as typeof fetch;

/** LinkedIn when all is well, except that it is silent when asked for one of these. */
const linkedin = (silentAbout: (url: string, nth: number) => boolean = () => false): Answer => (url, init) => {
  if (silentAbout(url, calls.filter((c) => c === url).length)) return silence(url, init);
  if (url.endsWith("/oauth/v2/accessToken")) return Response.json({ access_token: "renewed", expires_in: 5_184_000 });
  if (url.endsWith("?action=initializeUpload")) {
    const kind = url.includes("/images") ? "image" : "document";
    return Response.json({ value: { [kind]: `urn:li:${kind}:1`, uploadUrl: "https://www.linkedin.com/dms-uploads/1" } });
  }
  if (url.includes("/rest/documents/")) return Response.json({ status: "AVAILABLE" });
  if (url.endsWith("/rest/posts")) return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:1" } });
  return new Response(null, { status: 201 });
};

// The file a post is made with, as fetchMedia downloads it.
(https as unknown as { get: unknown }).get = (_url: URL, _options: unknown, done: (res: Readable) => void) => {
  const file = Object.assign(Readable.from([Buffer.alloc(100_000, 7)]), { statusCode: 200, headers: { "content-type": "application/pdf" } });
  queueMicrotask(() => done(file));
  return { on: () => {}, destroy: () => {} };
};

async function main() {
  const [{ db }] = await prisma.$queryRaw<{ db: string }[]>`select current_database() as db`;
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "") || !db.includes("test")) {
    throw new Error(`Refusing to run against ${db}: needs a local database with "test" in its name.`);
  }
  const ws = await prisma.workspace.create({ data: { name: "Timeouts", plan: "AGENCY" } });
  const user = await prisma.user.create({ data: { email: `${randomUUID()}@test.local`, role: "ADMIN", workspaceId: ws.id } });
  const client = await prisma.client.create({ data: { workspaceId: ws.id, name: "Northwind" } });
  const account = (platform: Platform, minutesLeft: number) =>
    prisma.socialAccount.create({
      data: {
        clientId: client.id, platform, displayName: "Northwind", externalId: `urn:li:person:${randomUUID()}`,
        accessToken: encrypt("stored"), refreshToken: encrypt("renew"), tokenExpires: new Date(Date.now() + minutesLeft * 60_000),
      },
    });
  const connected = async (id: string) => !!(await prisma.socialAccount.findUniqueOrThrow({ where: { id } })).refreshToken;

  console.log("renewing a platform's access");
  for (const platform of ["LINKEDIN", "INSTAGRAM", "YOUTUBE"] as const) {
    const works = await account(platform, 2);
    check(`${platform} is silent while the stored access still works: that is used`, (await ensureFreshAccessToken(works)) === "stored");
    const over = await account(platform, -2);
    calls = [];
    const error = await ensureFreshAccessToken(over).catch((e: Error) => e);
    if (platform === "INSTAGRAM") {
      check("...and after it ran out: says to connect again, because Instagram renews no such access", error instanceof ReconnectRequiredError && /Reconnect/.test(error.message) && !calls.length, error);
    } else {
      check("...and after it ran out: says to try again", error instanceof Error && !(error instanceof ReconnectRequiredError) && /didn't answer.*Try again/.test(error.message), error);
    }
    check("...the account stays connected", (await connected(works.id)) && (await connected(over.id)));
  }
  const unreadable = await account("LINKEDIN", -2);
  unreadable.refreshToken = "not one of Cue's";
  const broken = await ensureFreshAccessToken(unreadable).catch((e: Error) => e);
  check("a token Cue can't read: LinkedIn isn't blamed", broken instanceof Error && !/didn't answer/.test(broken.message), broken);

  // Instagram's access renews itself, and the token it was connected with ends after 60 days.
  process.env.CRON_SECRET = "cron";
  const yearly = await account("INSTAGRAM", 5 * 24 * 60);
  const renewedWith: string[] = [];
  answer = (url) => {
    const token = new URL(url).searchParams.get("access_token")!;
    if (url.includes("instagram")) renewedWith.push(token);
    return Response.json({ access_token: `${token}-again`, expires_in: 5 * 24 * 3600 });
  };
  for (let i = 0; i < 2; i++) {
    await keepalive(new NextRequest("http://localhost:3100/api/cron/keepalive", { method: "POST", headers: { Authorization: "Bearer cron" } }));
  }
  const now = await prisma.socialAccount.findUniqueOrThrow({ where: { id: yearly.id } });
  check("Instagram's access is renewed with the newest token each time", renewedWith.includes("stored-again") && !renewedWith.includes("renew") && (await ensureFreshAccessToken(now)) === "stored-again-again", renewedWith);
  answer = () => Response.json({ error: "invalid_grant" }, { status: 400 });
  const revoked = await account("YOUTUBE", -2);
  const error = await ensureFreshAccessToken(revoked).catch((e: Error) => e);
  check("access that Google took back: says to connect again", error instanceof ReconnectRequiredError && !(await connected(revoked.id)), error);

  console.log("\na post, when LinkedIn is silent");
  const { id: postId } = await prisma.post.create({
    data: {
      clientId: client.id, authorId: user.id, body: "Hello", status: "SCHEDULED", scheduledAt: new Date(Date.now() - 60_000),
      targets: { create: { accountId: (await account("LINKEDIN", -2)).id, platform: "LINKEDIN" } },
    },
  });
  const target = () => prisma.postTarget.findFirstOrThrow({ where: { postId } });
  answer = silence;
  await publishDueTargets();
  const waiting = await target();
  check("no renewed access: it waits for the next run and says why", waiting.status === "SCHEDULED" && /didn't answer/.test(waiting.error ?? ""), waiting);
  answer = linkedin((url) => url.endsWith("/rest/posts"));
  await publishDueTargets();
  const again = await target();
  check("no answer to the post: said in plain words", again.status === "SCHEDULED" && again.error === "The platform didn't answer in time.", again);
  answer = linkedin();
  await publishDueTargets();
  const live = await target();
  check("then LinkedIn answers: it goes out", live.status === "PUBLISHED" && live.error === null, live);

  // Two posts are due. The first takes so long that the run is nearly over.
  const two = await account("LINKEDIN", 60);
  await prisma.post.deleteMany({ where: { clientId: client.id } });
  for (const body of ["One", "Two"]) {
    await prisma.post.create({
      data: {
        clientId: client.id, authorId: user.id, body, status: "SCHEDULED", scheduledAt: new Date(Date.now() - 60_000),
        targets: { create: { accountId: two.id, platform: "LINKEDIN" } },
      },
    });
  }
  const works = linkedin();
  for (const [seconds, tries] of [[175, 1], [165, 2]]) {
    await prisma.post.updateMany({ where: { clientId: client.id }, data: { status: "SCHEDULED" } });
    await prisma.postTarget.updateMany({ where: { accountId: two.id }, data: { status: "SCHEDULED", attempts: 0 } });
    answer = (url, init) => {
      Date.now = () => realNow() + seconds * 1000;
      return works(url, init);
    };
    await publishDueTargets();
    Date.now = realNow;
    const tried = await prisma.postTarget.count({ where: { accountId: two.id, attempts: 1 } });
    check(`${200 - seconds} seconds left in a run: ${tries === 1 ? "too few to start another post" : "the next post is started"}`, tried === tries, tried);
  }

  console.log("\nLinkedIn's uploads");
  const publish = (type: "IMAGE" | "DOCUMENT", deadline?: number) =>
    linkedinAdapter.publish({ body: "Hello", accessToken: "tok", externalId: "urn:li:person:1", media: [{ type, url: "https://cdn.example.com/file.pdf" }], deadline });
  answer = linkedin((url) => url.includes("initializeUpload"));
  check("silent when asked for an upload address", /^TimeoutError/.test(await problem(publish("IMAGE"))));
  answer = linkedin((url) => url.includes("dms-uploads"));
  check("silent when sent the file", /^TimeoutError/.test(await problem(publish("IMAGE"))));
  calls = [];
  answer = linkedin((url, nth) => url.includes("/rest/documents/") && nth === 1);
  const sent = await publish("DOCUMENT").catch((e: Error) => e);
  const asked = calls.filter((url) => url.includes("/rest/documents/")).length;
  check("silent once about a document it is preparing: Cue asks again", !(sent instanceof Error) && asked === 2, { sent, asked });
  const documentPost = async () => {
    calls = [];
    let result: unknown;
    const seconds = await withFastClock(async () => {
      result = await publish("DOCUMENT", Date.now() + 200_000).catch((e: Error) => e);
    });
    return { seconds, posted: !(result instanceof Error) && calls.filter((url) => url.endsWith("/rest/posts")).length === 1, result };
  };
  answer = linkedin((url) => url.includes("/rest/documents/"));
  const never = await documentPost();
  // It takes 40 seconds. A busy computer is late, which counts 50 times on this clock.
  check("silent for good about that document: the post is made all the same, in good time", never.posted && never.seconds < 150, never);
  // The headers of an answer, and then nothing.
  const stalled = linkedin();
  answer = (url, init) => {
    if (!url.includes("/rest/documents/")) return stalled(url, init);
    return new Response(new ReadableStream({ start: (body) => init!.signal!.addEventListener("abort", () => body.error(init!.signal!.reason)) }));
  };
  const half = await documentPost();
  check("...also when its answers break off", half.posted && half.seconds < 150, half);

  calls = [];
  answer = linkedin();
  check("no time left in this run: nothing is sent", (await problem(publish("DOCUMENT", Date.now() - 1))) === "Error: LinkedIn upload timed out." && !calls.length, calls);

  console.log("\nthe names of LinkedIn Pages");
  const pages = (about: { [path: string]: Response | null }): Answer => (url, init) => {
    if (url.includes("organizationAcls")) return Response.json({ elements: [{ role: "ADMINISTRATOR", organization: "urn:li:organization:7" }] });
    return about[url.includes("organizationsLookup") ? "lookup" : "page"] ?? silence(url, init);
  };
  const names = async () => (await listPostablePages("tok")).map((p) => p.name).join();
  answer = pages({ page: null, lookup: Response.json({ results: { 7: { localizedName: " Northwind Ltd " } } }) });
  check("silent about a Page: the other way to its name is tried", (await names()) === "Northwind Ltd");
  answer = pages({ page: null, lookup: null });
  check("silent about both: it can still be connected", (await names()) === "LinkedIn Page 7");

  console.log("\nwhat people read");
  answer = silence;
  const youtube = await account("YOUTUBE", 60);
  await prisma.workspace.update({ where: { id: ws.id }, data: { earlyFeatures: ["reply_desk"] } });
  const { id: commentId } = await prisma.inboxComment.create({
    data: { accountId: youtube.id, clientId: client.id, platform: "YOUTUBE", externalId: randomUUID(), mediaId: "v1", text: "Hi", postedAt: new Date() },
  });
  const reply = await postDeskReply(user, commentId, "Hello").catch((e: Error) => e);
  check("a reply from the Reply Desk", reply instanceof Error && reply.message === "The platform didn't answer in time.", reply);
  await prisma.post.create({
    data: {
      clientId: client.id, authorId: user.id, body: "Video", status: "PUBLISHED",
      targets: { create: { accountId: youtube.id, platform: "YOUTUBE", status: "PUBLISHED", externalPostId: "v1", publishedAt: new Date(Date.now() - 3_600_000) } },
      media: { create: { type: "IMAGE", role: "COVER", url: "https://cdn.example.com/cover.jpg", storageKey: "cover.jpg" } },
    },
  });
  await applyPublishingEnhancements(Date.now() + 60_000);
  const thumbnail = await prisma.postTarget.findFirstOrThrow({ where: { accountId: youtube.id } });
  check("a video's own thumbnail", thumbnail.enhancementError === "The platform didn't answer in time.", thumbnail.enhancementError);

  console.log("\nthe picture of a link page");
  faster = 5; // drawing takes a moment
  await prisma.bioPage.create({ data: { clientId: client.id, slug: "northwind", title: "Fresh bread", published: true } });
  const draw = async (title: string) => {
    await prisma.bioPage.update({ where: { slug: "northwind" }, data: { title } });
    calls = [];
    const picture = Buffer.from(await (await sharePicture({ params: Promise.resolve({ slug: "northwind" }) })).arrayBuffer());
    return { isPicture: picture.subarray(1, 4).toString() === "PNG", picture, asked: calls.length };
  };
  answer = () => new Promise(() => {}); // the library's own calls have no limit
  await draw("Fresh bread"); // the first one loads the library
  const full = await draw("Fresh bread");
  const plain = await draw("Fresh 🥐 नमस्ते");
  check("a title in plain letters asks nobody", full.isPicture && full.asked === 0 && !full.picture.equals(plain.picture), full.asked);
  check("silent when asked for an emoji: there is a picture without it", plain.isPicture && plain.asked > 0, plain.asked);
  answer = () => new Response("Not found", { status: 404 });
  const refused = await draw("Fresh 🥐 नमस्ते");
  check("...also when it refuses", refused.isPicture && refused.asked > 0, refused.asked);
  faster = 50;

  console.log("\nstorage");
  let requests: string[] = [];
  let mode: "silent" | "breaks off" | "answers" = "silent";
  let kept = ""; // a file it can't delete
  const deleted: string[][] = []; // the files of each request to delete many
  const silent = createServer(async (req, res) => {
    requests.push(req.method!);
    if (mode === "breaks off") res.writeHead(200, { "content-type": "application/xml" }).write("<");
    if (mode !== "answers") return;
    let body = "";
    for await (const chunk of req.setEncoding("utf8")) body += chunk;
    deleted.push([...body.matchAll(/<Key>(.+?)<\/Key>/g)].map((m) => m[1]));
    const error = kept && `<Error><Key>${kept}</Key><Code>InternalError</Code><Message>Try later</Message></Error>`;
    res.writeHead(200, { "content-type": "application/xml" }).end(`<DeleteResult>${error}</DeleteResult>`);
  });
  await new Promise<void>((ready) => silent.listen(0, "127.0.0.1", ready));
  Object.assign(process.env, {
    R2_PUBLIC_URL: "https://r2.test",
    MEDIA_DISK_ENDPOINT: `http://127.0.0.1:${(silent.address() as AddressInfo).port}`, MEDIA_DISK_BUCKET: "media",
    MEDIA_DISK_ACCESS_KEY_ID: "test", MEDIA_DISK_SECRET_ACCESS_KEY: "test", MEDIA_DISK_PUBLIC_URL: "https://disk.test",
  });
  const disk = diskStorage()!;
  const files = Array.from({ length: 20 }, (_, i) => ({ url: `https://disk.test/posts/${ws.id}/${i}.jpg`, sizeBytes: 5 }));
  limits.length = 0;
  const measured = await measureMedia(files);
  check("silent about a post's files: it is saved without their sizes", measured?.length === 20 && measured.every((m) => m.sizeBytes === undefined), measured?.[0]);
  check("...all 20 files share one limit of 10 seconds", limits.join() === "10000", limits);
  const stopped = async (work: Promise<unknown>) => /^(Timeout|Abort)Error/.test(await problem(work));
  requests = [];
  check("silent when sent a file", await stopped(putObject(disk, "a.txt", Buffer.from("a"), "text/plain")));
  limits.length = 0;
  check("silent when told to delete one", await stopped(deleteObject(disk, "a.txt")));
  check("...or many", await stopped(deleteObjects(disk, ["a.txt", "b.txt"])));
  const left = await deleteEach(disk, ["a.txt", "b.txt"]);
  check("...or one by one: every file that is still there is named", left.map((f) => f.key).sort().join() === "a.txt,b.txt", left);
  check("...each of these within 20 seconds, however often it is tried", limits.join() === "20000,20000,20000,20000", limits);
  // How often the library tries the upload depends on how busy this computer is. The rest is one, one and two.
  check("...and the disk really was asked, every time", requests.includes("PUT") && requests.filter((method) => method !== "PUT").length === 4, requests);
  logged = [];
  await removeUnusedMedia(["https://disk.test/posts/a.jpg", "https://r2.test/posts/b.jpg", "https://disk.test/posts/c.jpg"]);
  check(
    "silent when told to delete a post's files: the log names them, and the other store is asked too",
    logged.length === 2 && /store=disk files=\["posts\/a\.jpg","posts\/c\.jpg"\]/.test(logged[0]) && /store=r2 files=\["posts\/b\.jpg"\]/.test(logged[1]), logged,
  );
  mode = "breaks off";
  const broke = await problem(putObject(disk, "a.txt", Buffer.from("a"), "text/plain"));
  check("an answer to a file that breaks off", /aborted/i.test(broke), broke);
  mode = "answers";
  limits.length = 0;
  await deleteObjects(disk, Array.from({ length: 250 }, (_, i) => `${i}.jpg`));
  check("250 files go in three requests, each with its own limit", deleted.map((keys) => keys.length).join() === "100,100,50" && new Set(deleted.flat()).size === 250 && limits.length === 3, deleted.map((keys) => keys.length));
  kept = "posts/a.jpg";
  logged = [];
  await removeUnusedMedia(["https://disk.test/posts/a.jpg", "https://disk.test/posts/c.jpg"]);
  check("a post's file that the disk couldn't delete is named in the log", logged.length === 1 && logged[0].includes("store=disk") && logged[0].includes("Not deleted: posts/a.jpg (InternalError)"), logged);
  silent.closeAllConnections();
  silent.close();

  console.log("\nemail");
  process.env.RESEND_API_KEY = "test";
  answer = silence;
  const invite = { to: "new@test.local", link: "https://cue.test/i", workspaceName: "W", inviterName: "M", inviterEmail: "m@test.local", role: "MANAGER" as const };
  check("silent when sent an invitation: the inviter hears it didn't go", /^TimeoutError/.test(await problem(sendInviteEmail(invite))));

  const draft = await prisma.post.create({
    data: { clientId: client.id, authorId: user.id, body: "To approve", targets: { create: { accountId: two.id, platform: "LINKEDIN" } } },
  });
  const share = await createApprovalLink(user, draft.id, "lead@brand.test");
  check("silent when sent an approval link: the link is there, and nobody says it was emailed", !share.emailed && share.link.includes("/approve/"));
  const token = share.link.split("/approve/")[1];
  const review = await loadReview(token);
  let email = "";
  answer = (url, init) => ((email = JSON.parse(String(init?.body)).text), silence(url, init));
  const { NODE_ENV } = process.env;
  Object.assign(process.env, { NODE_ENV: "production" });
  const codeSent = await sendReviewCode(token).catch((e: Error) => e);
  Object.assign(process.env, { NODE_ENV });
  const code = /\b\d{6}\b/.exec(email)?.[0];
  const decided = await decideOnLink({ token, code, decision: "APPROVED", expectedHash: review.state === "open" ? review.hash : "" }).catch((e: Error) => e);
  check("silent when sent an approval code: when it arrives after all, it works", "sentTo" in codeSent && !(decided instanceof Error), [codeSent, decided]);

  const buys = async (id: string) => {
    await prisma.pendingCheckout.create({ data: { razorpaySubscriptionId: id, razorpayPlanId: "plan", email: `${id}@test.local`, workspaceName: id, plan: "PRO", period: "monthly" } });
    const done = await completeGuestCheckout(id, { id, plan_id: "plan", status: "active", current_start: null, current_end: null, notes: {} });
    return done?.kind === "ready" && done.active ? done.emailed : "not ready";
  };
  answer = silence;
  check("silent when sent the welcome to a buyer: the plan is on, and nobody says it was emailed", (await buys("sub_silent")) === false);
  answer = () => Response.json({ id: "1" });
  check("...which is only said when it was", (await buys("sub_sent")) === true);

  console.log("\nthe sign-in service");
  Object.assign(process.env, { NEXT_PUBLIC_SUPABASE_URL: "http://localhost:3100", NEXT_PUBLIC_SUPABASE_ANON_KEY: "test", PLATFORM_ADMIN_EMAILS: "admin@test.local" });
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  /** A browser that is signed in until so many hours from now. */
  const browser = (hours: number) => {
    const until = Math.floor(Date.now() / 1000) + hours * 3600;
    const session = {
      access_token: `${part({ alg: "HS256", typ: "JWT" })}.${part({ sub: "1", email: user.email, exp: until })}.c2ln`,
      refresh_token: "renew", token_type: "bearer", expires_in: 3600, expires_at: until, user: { id: "1" },
    };
    const cookie = `sb-localhost-auth-token=base64-${part(session)}`;
    return (path: string, init?: { method: string; body?: string }) => new NextRequest(`http://localhost:3100${path}`, { headers: { cookie }, ...init });
  };
  /** The service answers, and refuses. */
  const refusing = (status: number, code: string): Answer => () =>
    Response.json({ code, message: code }, { status, headers: { "x-supabase-api-version": "2024-01-01" } });
  const visit = async () => (await proxy(browser(-1)("/dashboard"))).cookies.getAll();
  calls = [];
  answer = silence;
  const cookies = await visit();
  check("silent when a session has to be renewed: nobody is signed out", calls.some((url) => url.includes("/auth/v1/token")) && cookies.length === 0, cookies);
  answer = refusing(400, "refresh_token_not_found");
  const ended = await visit();
  check("...only when it says that the session is over", ended.length === 1 && ended[0].value === "", ended);
  answer = silence;
  const from = browser(1);
  const codeFrom = (email: string) => from("/api/mobile/v1/auth/verify", { method: "POST", body: JSON.stringify({ email, code: "123456", deviceName: "Phone" }) });
  const confirmAgain = () => reverifyAuth(codeFrom("admin@test.local"), { id: "1", email: "admin@test.local" } as MobileSession).catch((e: Error) => e);
  const tried = await confirmAgain();
  check("silent when a signed-in admin sends a code from the app: the code isn't blamed", tried instanceof MobileError && tried.status === 503, tried);
  answer = refusing(403, "otp_expired");
  const wrong = await confirmAgain();
  check("...and the service isn't when the code was wrong", wrong instanceof MobileError && wrong.status === 401 && !/service/.test(wrong.message), wrong);
  answer = silence;
  const refusal = async (email: string) => {
    let said: unknown;
    limits.length = 0;
    const seconds = await withFastClock(async () => {
      said = await verifyAuth(codeFrom(email)).catch((e: MobileError) => `${e.status} ${e.code}: ${e.message}`);
    });
    return { said, seconds, limit: limits[0] ?? 0 };
  };
  const [admin, stranger] = [await refusal("admin@test.local"), await refusal("stranger@test.local")];
  check("...before they are signed in, the answer doesn't tell whose address is an admin's", admin.said === stranger.said && /^401 .*isn't answering/.test(String(admin.said)), [admin, stranger]);
  check("...nor does the time it takes", stranger.seconds >= 4 && admin.seconds >= 4 && admin.limit > 0 && admin.limit < 4_000, [admin, stranger]);

  // Someone who is signed in, as every page and action sees them then. Nobody
  // can say who they are, and none of them may take that for a stranger.
  const { headers, cookies: jar } = from("/");
  const signedIn = <T>(work: () => Promise<T>) =>
    workAsyncStorage.run({ route: "/", incrementalCache: {}, afterContext: { after: () => {} } } as never, () =>
      workUnitAsyncStorage.run({ type: "request", phase: "action", headers, cookies: jar, userspaceMutableCookies: jar } as never, work),
    );
  const inviteToken = "t".repeat(40);
  await prisma.invite.create({
    data: {
      workspaceId: ws.id, email: user.email, role: "MANAGER", tokenHash: hashInviteToken(inviteToken), tokenEnc: encrypt(inviteToken),
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });
  const oauthClient = await prisma.oAuthClient.create({ data: { name: "Assistant", redirectUris: ["https://claude.ai/api/mcp/auth_callback"] } });
  const consent = {
    response_type: "code", client_id: oauthClient.id, redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    code_challenge: "c".repeat(43), code_challenge_method: "S256", state: "s",
  };
  const screens: Record<string, () => Promise<unknown>> = {
    "the app": () => AppLayout({ children: null }),
    "the admin panel": () => AdminLayout({ children: null }),
    "/onboarding": () => OnboardingPage({ searchParams: Promise.resolve({}) }),
    "/locked": () => LockedPage(),
    "/invite": () => InvitePage({ params: Promise.resolve({ token: inviteToken }) }),
    "/oauth/authorize": () => AuthorizePage({ searchParams: Promise.resolve(consent) }),
  };
  for (const [name, screen] of Object.entries(screens)) {
    const shown = await signedIn(screen).catch((e: Error & { digest?: string }) => e.digest ?? e);
    check(`${name} says that Cue can't check their sign-in`, (shown as { type?: unknown })?.type === SignInUnreachable, shown);
  }
  const unchecked = /^Cue can't check your sign-in right now/;
  for (const [name, load] of Object.entries({ "a page they click on": getCurrentUser, "a page of the admin panel": requirePlatformAdmin })) {
    const e = (await signedIn<unknown>(load).catch((e) => e)) as { message?: string; digest?: string } | null;
    check(`${name}: an error the page knows, not "page not found"`, unchecked.test(e?.message ?? "") && e?.digest === "SIGN_IN_UNREACHABLE", e);
  }

  Object.assign(process.env, { RAZORPAY_KEY_ID: "rzp_test_1", RAZORPAY_KEY_SECRET: "secret", RAZORPAY_WEBHOOK_SECRET: "test" });
  for (const plan of ["PRO", "AGENCY"]) for (const period of ["MONTHLY", "ANNUAL"]) process.env[`RAZORPAY_PLAN_${plan}_${period}`] = `plan_${plan}_${period}`;
  check("the checkout isn't the one for strangers, who pay for a new workspace", (await signedIn(getCheckoutAccount)).kind === "unavailable");
  const buy = { plan: "PRO", period: "monthly", workspaceName: "Northwind", email: user.email, workspaceId: ws.id };
  const actions: Record<string, () => Promise<{ ok: boolean; error?: string }>> = {
    "paying as a stranger": () => startGuestCheckout(buy),
    "paying for their workspace": () => startCheckout(buy),
    "making a workspace at checkout": () => createCheckoutWorkspace({ name: "Northwind" }),
    "stopping the renewal": () => cancelAutoRenew(),
    "making a workspace": () => createWorkspace("Northwind"),
    "accepting an invite": () => acceptInvite(inviteToken),
  };
  for (const [name, action] of Object.entries(actions)) {
    const result = await signedIn(action);
    check(`${name}: refused, and says why`, !result.ok && unchecked.test(result.error!), result);
  }
  for (const [name, route, request] of [
    ["sending a file", upload, from("/api/upload", { method: "POST" })],
    ["asking where to send one", presign, from("/api/upload/presign", { method: "POST" })],
    ["downloading the leads", leads, from("/api/automations/leads")],
    ["downloading a list of the admin panel", (req: NextRequest) => adminExport(req, { params: Promise.resolve({ kind: "users" }) }), from("/admin/export/users")],
  ] as const) {
    const res = await signedIn(() => route(request));
    const { error } = (await res.json()) as { error: string };
    check(`${name}: refused, and says why`, res.status === 503 && unchecked.test(error), { status: res.status, error });
  }
  const to = await signedIn(() => connectingUser(from("/api/oauth/linkedin/callback?code=1"), "linkedin"));
  check("connecting an account goes back to Clients, not to the sign-in page", to instanceof Response && to.headers.get("location")!.endsWith("/clients?error=connect_failed"), to);

  // The plan would look unpaid otherwise, and they could pay for it again.
  await prisma.workspace.update({ where: { id: ws.id }, data: { plan: "FREE" } });
  await prisma.subscription.create({
    data: { workspaceId: ws.id, razorpaySubscriptionId: "sub_1", razorpayPlanId: "plan_PRO_MONTHLY", plan: "PRO", period: "monthly", status: "created", createdByEmail: user.email },
  });
  const razorpaySays = (status: string): Answer => (url, init) =>
    url.includes("razorpay") ? Response.json({ id: "sub_1", status, current_start: 1, current_end: 2, notes: [] }) : silence(url, init);
  const confirm = () =>
    signedIn(() =>
      confirmCheckout({
        razorpay_payment_id: "pay_1", razorpay_subscription_id: "sub_1",
        razorpay_signature: createHmac("sha256", "secret").update("pay_1|sub_1").digest("hex"),
      }),
    );
  const planNow = async () => (await prisma.workspace.findUniqueOrThrow({ where: { id: ws.id } })).plan;
  answer = razorpaySays("active");
  const paid = await confirm();
  check("someone who has just paid gets their plan all the same", paid.ok && paid.data.active && (await planNow()) === "PRO", [paid, await planNow()]);
  calls = [];
  answer = razorpaySays("expired");
  const replayed = await confirm();
  check(
    "...once: an old proof of payment changes nothing, and tells whoever has it nothing",
    replayed.ok && !replayed.data.active && !replayed.data.workspace && !calls.some((url) => url.includes("razorpay")) && (await planNow()) === "PRO",
    [replayed, calls, await planNow()],
  );
  answer = silence;
  check("none of the calls above would have waited for ever", !waitForEver.size, waitForEver);

  console.log("\nsigned in, and it answers again");
  answer = () => Response.json({ id: "1", aud: "authenticated", email: user.email, app_metadata: {}, user_metadata: {}, created_at: "" });
  await prisma.membership.create({ data: { userId: user.id, workspaceId: ws.id, role: "ADMIN" } });
  const told = () => signedIn(requireUser).then((u) => u.email, (e: ApiError) => `${e.status} ${e.message}`);
  const member = await told();
  check("a member is let in", member === user.email, member);
  const lockedOut: [string, () => Promise<unknown>, RegExp][] = [
    ["their workspace is suspended", () => prisma.workspace.update({ where: { id: ws.id }, data: { suspendedAt: new Date() } }), /^403 This workspace is suspended/],
    ["they are banned", () => prisma.user.update({ where: { id: user.id }, data: { bannedAt: new Date() } }), /^403 This account has been suspended/],
    ["they were removed", () => prisma.user.update({ where: { id: user.id }, data: { bannedAt: null, memberships: { deleteMany: {} } } }), /^403 You're not in a workspace/],
  ];
  for (const [name, change, reason] of lockedOut) {
    await change();
    const said = await told();
    check(`${name}: they are told, and not to sign in`, reason.test(said), said);
  }

  console.log("\nevery call in src/");
  // Those made in the browser may wait: whoever is there can see it and leave.
  const inBrowser = (file: string, code: string) => /^["']use client["']/.test(code) || file === "src/lib/site-analytics/tracker.ts";
  // A library that calls a service gets its limit where its client is made.
  const makesClient = /^(createClient|createServerClient|S3Client|Anthropic)$/;
  let found = 0;
  let clients = 0;
  const endless: string[] = [];
  for (const name of readdirSync("src", { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(name)) continue;
    const file = `src/${name.replaceAll("\\", "/")}`;
    const code = readFileSync(file, "utf8");
    if (inBrowser(file, code)) continue;
    const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
    const where = (node: ts.Node) => `${file}:${source.getLineAndCharacterOfPosition(node.pos).line + 1}`;
    const look = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.expression.getText() === "fetch") {
        found++;
        if (!node.getText().includes("signal")) endless.push(where(node));
      } else if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && node.arguments?.length && makesClient.test(node.expression.getText())) {
        clients++;
        if (!/authFetch\(|requestTimeout|timeout:/.test(node.getText())) endless.push(where(node));
      }
      ts.forEachChild(node, look);
    };
    look(source);
  }
  check("has a time limit", found > 40 && clients === 5 && !endless.length, { found, clients, endless });

  console.log(`\n${passed} passed, ${failed} failed`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => {
  console.log(e);
  await prisma.$disconnect();
  process.exit(1);
});
