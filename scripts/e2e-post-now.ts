/*
 * "Post now" and Retry: Cue answers first and sends the post after that. A post
 * that can't go out is refused at once, none stays at "Publishing" for ever,
 * none goes out twice, and at most two with a video are sent at the same time.
 * Against a THROWAWAY local Postgres:
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:55432/cue_test NEXT_RUNTIME=nodejs \
 *   TOKEN_ENC_KEY=<64 hex> npx tsx scripts/e2e-post-now.ts
 * How the screens follow a post is in e2e-post-watch.ts and test/browser.py.
 */
import "next/dist/server/node-environment-baseline"; // before any other part of Next
import { randomUUID } from "crypto";
import { EventEmitter } from "events";
import { readFileSync } from "fs";
import { createServer } from "http";
import https from "https";
import type { AddressInfo } from "net";
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";
import { workUnitAsyncStorage } from "next/dist/server/app-render/work-unit-async-storage.external";
import { NextRequest } from "next/server";
import type { ApprovalStatus, MediaType, Platform, PostStatus, SocialAccount, TargetStatus, User } from "@prisma/client";
import type { ActionResult } from "@/lib/action-result";
import type { StatusAnswer } from "@/lib/post-watch";
import { disconnectAccount, duplicatePost, reschedulePost, retryPost, savePost, setApproval, updatePost } from "@/lib/actions";
import { bulkTargetAction, releaseStuckTarget, retryTarget } from "@/lib/admin-actions";
import { ApiError, generateApiKey } from "@/lib/api";
import { contentHash } from "@/lib/approvals";
import { findTool } from "@/lib/connector/tools";
import { encrypt } from "@/lib/crypto";
import { getCalendarPosts, getDashboardStats } from "@/lib/data";
import { createPostForUser, postSchema, type PostInput } from "@/lib/posts";
import { prisma } from "@/lib/prisma";
import { MAX_ATTEMPTS, publishDueTargets, publishPostNow, rollUpPostStatus, sendDuePost, sendDuePostAfterResponse } from "@/lib/publish";
import { loadQueue } from "@/lib/queue";
import { GET as status } from "@/app/api/posts/status/route";
import { POST as createPost } from "@/app/api/v1/posts/route";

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
console.error = () => {};
console.warn = () => {};

// ------------------------------------------------------------ LinkedIn, and where the videos are
let sent: string[] = []; // the caption of each post it got
let whileSending: () => unknown = () => {};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (!String(input).endsWith("/rest/posts")) throw new Error(`no stand-in for ${input}`);
  await whileSending();
  const caption = (JSON.parse(String(init?.body)) as { commentary: string }).commentary;
  sent.push(caption);
  if (caption.includes("refused")) return Response.json({ message: "no" }, { status: 422 });
  return new Response(null, { status: 201, headers: { "x-restli-id": `urn:li:share:${sent.length}` } });
}) as typeof fetch;
const sentTimes = (caption: string) => sent.filter((c) => c === caption).length;

let asked: string[] = []; // the videos Cue wanted
let loading: (() => void)[] = []; // each of these ends one download
Object.assign(https, {
  get: (url: URL) => {
    asked.push(url.pathname.slice(1));
    const request = Object.assign(new EventEmitter(), { destroy() {} });
    loading.push(() => request.emit("error", new Error("the video is gone")));
    return request;
  },
});

// Cue's own storage. It says when a file was last written, once `meanwhile` is done.
let written = 0;
let meanwhile: () => unknown = () => {};
const storage = createServer(async (_, res) => {
  await meanwhile();
  res.writeHead(200, { "Content-Length": 5, "Last-Modified": new Date(written).toUTCString() }).end();
});

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until(what: () => unknown) {
  for (let i = 0; i < 200 && !(await what()); i++) await wait(25);
}

/** Runs `work` as Next runs a request, of `user` if it's given. Resolves to its result and to what it left for after the response. */
async function inRequest<T>(work: () => Promise<T>, user?: User) {
  const later: (() => Promise<unknown>)[] = [];
  const { headers, cookies } = new NextRequest("http://localhost/", { headers: user && { cookie: `cue_dev_user=${encodeURIComponent(user.email)}` } });
  const request = { route: "/", incrementalCache: {}, afterContext: { after: (task: () => Promise<unknown>) => later.push(task) } };
  const result = await workAsyncStorage.run(request as never, () =>
    workUnitAsyncStorage.run({ type: "request", phase: "action", headers, cookies, userspaceMutableCookies: cookies } as never, work),
  );
  return { result, later };
}

async function main() {
  const [{ db }] = await prisma.$queryRaw<{ db: string }[]>`select current_database() as db`;
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "") || !db.includes("test")) {
    throw new Error(`Refusing to run against ${db}: needs a local database with "test" in its name.`);
  }
  const workspace = async (name: string) => {
    const ws = await prisma.workspace.create({ data: { name, plan: "AGENCY" } });
    const user = await prisma.user.create({
      data: { email: `${randomUUID()}@test.local`, role: "ADMIN", workspaceId: ws.id, memberships: { create: { workspaceId: ws.id, role: "ADMIN" } } },
    });
    return { user, client: await prisma.client.create({ data: { workspaceId: ws.id, name } }) };
  };
  const { user, client } = await workspace("Northwind");
  const other = await workspace("Other");
  const account = (platform: Platform = "LINKEDIN") =>
    prisma.socialAccount.create({
      data: {
        clientId: client.id, platform, displayName: "Northwind", externalId: `urn:li:person:${randomUUID()}`,
        accessToken: encrypt("stored"), tokenExpires: new Date(Date.now() + 86_400_000),
      },
    });
  const accounts = [await account(), await account(), await account()];
  const HOUR = 3_600_000;
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  /** A post that was due an hour ago, with one account per target status given. */
  const post = (
    body: string, status: PostStatus, targets: TargetStatus[],
    { approval = "APPROVED", due = -HOUR, on = accounts, file }: { approval?: ApprovalStatus; due?: number; on?: SocialAccount[]; file?: MediaType } = {},
  ) =>
    prisma.post.create({
      data: {
        clientId: client.id, authorId: user.id, body, status, approval, scheduledAt: new Date(Date.now() + due),
        targets: {
          create: targets.map((status, i) => ({
            accountId: on[i].id, platform: on[i].platform, status,
            ...(status === "FAILED" ? { attempts: 3, error: "LinkedIn said no." } : {}),
            ...(status === "PROCESSING" ? { attempts: 1, claimedAt: new Date() } : {}),
          })),
        },
        media: { create: file ? [{ type: file, url: `https://elsewhere.test/${encodeURIComponent(body)}`, storageKey: `posts/${randomUUID()}`, sortOrder: 0 }] : [] },
      },
    });
  const now = (id: string) =>
    prisma.post.findUniqueOrThrow({ where: { id }, select: { status: true, targets: { select: { status: true, attempts: true, error: true }, orderBy: { accountId: "asc" } } } });
  const statusOf = async (id: string) => (await now(id)).status;
  const refusal = (id: string) => publishPostNow(id).then(() => "it went through", (e) => (e instanceof ApiError ? `${e.status} ${e.message}` : String(e)));
  // The database refuses every change to the accounts of a post that is called Broken.
  await prisma.$executeRaw`
    CREATE FUNCTION break() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF (SELECT "body" FROM "Post" WHERE "id" = NEW."postId") = 'Broken' THEN RAISE EXCEPTION 'broken'; END IF;
      RETURN NEW;
    END $$`;
  await prisma.$executeRaw`CREATE TRIGGER break BEFORE UPDATE ON "PostTarget" FOR EACH ROW EXECUTE FUNCTION break()`;

  console.log("a post that can't go out");
  const paused = await post("Paused", "FAILED", ["FAILED"]);
  const before = JSON.stringify(await now(paused.id));
  await prisma.platformSettings.create({ data: { publishingPaused: true } });
  check("while publishing is paused: refused", /^503 .*paused/.test(await refusal(paused.id)));
  check("...and the post keeps its status and reason", JSON.stringify(await now(paused.id)) === before, await now(paused.id));
  await prisma.platformSettings.updateMany({ data: { publishingPaused: false } });
  const unread = await post("Unread", "SCHEDULED", ["SCHEDULED"], { approval: "PENDING" });
  check("waiting for approval: refused, and still waiting", /^409 .*awaiting approval/.test(await refusal(unread.id)) && (await statusOf(unread.id)) === "SCHEDULED");
  const gone = await post("Gone out", "PARTIAL", ["PUBLISHED", "PUBLISHED"]);
  check("gone out already: refused", /^409 .*already gone out/.test(await refusal(gone.id)));
  check("...and the post says that it's published", (await statusOf(gone.id)) === "PUBLISHED", await now(gone.id));
  const going = await post("Going out", "FAILED", ["PROCESSING"]);
  check("going out right now: refused, and it says so", /^409 .*going out right now/.test(await refusal(going.id)) && (await statusOf(going.id)) === "PUBLISHING");
  const homeless = await post("No account", "FAILED", []);
  check("none of its accounts is connected any more: refused", /^409 None of this post's accounts/.test(await refusal(homeless.id)));
  const broken = await post("Broken", "FAILED", ["FAILED"]);
  const error = await refusal(broken.id);
  check("the database fails halfway: nothing has changed, so it isn't Publishing for ever", error.includes("broken") && (await statusOf(broken.id)) === "FAILED", [error, await now(broken.id)]);
  check("nothing was sent for any of these", sent.length === 0, sent);

  console.log("\na post is changed while it waits to be sent");
  const states = async (posts: { id: string }[]) => {
    for (const { id } of posts) await rollUpPostStatus(id);
    return (await Promise.all(posts.map(({ id }) => statusOf(id)))).join();
  };
  const saved = await states([
    await post("Draft", "DRAFT", ["SCHEDULED"]),
    await post("For later", "SCHEDULED", ["SCHEDULED"], { due: HOUR }),
    await post("Due", "SCHEDULED", ["SCHEDULED"]),
    await post("Half out", "DRAFT", ["PUBLISHED", "SCHEDULED"]),
  ]);
  check("saved again as a draft or for later: it stays that, unless some of it went out", saved === "DRAFT,SCHEDULED,PUBLISHING,PUBLISHING", saved);
  const orphans = await states([await post("Orphan", "PUBLISHING", []), await post("Draft", "DRAFT", []), await post("Planned", "SCHEDULED", [])]);
  check("its only account is disconnected: failed if it was going out, a draft and a planned one stay as they are", orphans === "FAILED,DRAFT,SCHEDULED", orphans);

  console.log("\nthe answer comes first");
  await prisma.post.deleteMany();
  const data = (body: string, extra: Partial<PostInput> = {}) =>
    postSchema.parse({ clientId: client.id, body, accountIds: [accounts[0].id], media: [], action: "now", ...extra });
  const app = await inRequest(() => createPostForUser(user, data("From the app"), { wait: false }));
  check("in the app: answered as Publishing, before LinkedIn heard of it", app.result.post.status === "PUBLISHING" && !sent.length && app.later.length === 1, [app, sent]);
  await app.later[0]();
  check("...then it goes out", sentTimes("From the app") === 1 && (await statusOf(app.result.post.id)) === "PUBLISHED");
  const { key, prefix, hash } = generateApiKey();
  await prisma.apiKey.create({ data: { workspaceId: user.workspaceId, userId: user.id, name: "test", prefix, hash } });
  const asks = { clientId: client.id, accountIds: [accounts[0].id], action: "now" };
  const ways = {
    "through the API": async (body: string) =>
      (await createPost(new Request("http://localhost/api/v1/posts", { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: JSON.stringify({ ...asks, body }) }))).json(),
    "through an AI assistant": (text: string) => findTool("create_post")!.run({ ...asks, text }, { user, caller: user.id, origin: "http://localhost" }),
  };
  for (const [way, create] of Object.entries(ways)) {
    const answer = async (text: string) => {
      const { result, later } = await inRequest(() => create(text));
      return { ...(result as { id: string; status: PostStatus }), later };
    };
    const out = await answer(way);
    check(`${way}: the answer says where it landed`, out.status === "PUBLISHED" && !out.later.length && sentTimes(way) === 1, out);
    const refused = await answer(`refused ${way}`);
    check("...also when LinkedIn refused it", refused.status === "PUBLISHING" && !refused.later.length && (await now(refused.id)).targets[0].error?.includes("422"), refused);
  }

  console.log("\nwhat the composer hears");
  sent = [];
  const answerOf = async <T>(work: () => Promise<ActionResult<T>>) => {
    const { result, later } = await inRequest(work, user);
    return { ...(result.ok ? { data: result.data, error: "" } : { data: null, error: result.error }), later };
  };
  const tomorrow = new Date(Date.now() + 24 * HOUR).toISOString();
  const pressed = await answerOf(() => savePost(data("Pressed")));
  check("Post now: it's going out, and nothing was sent yet", pressed.data?.goingOut && !sent.length && pressed.later.length === 1, [pressed, sent]);
  await pressed.later[0]();
  check("...then it goes out", sentTimes("Pressed") === 1 && (await statusOf(pressed.data!.id)) === "PUBLISHED", sent);
  const waiting = await answerOf(() => savePost(data("Waiting", { approvalMode: "approve" })));
  const planned = await answerOf(() => savePost(data("Planned", { action: "schedule", scheduledAt: tomorrow })));
  const draft = await answerOf(() => savePost(data("Draft", { action: "draft" })));
  check("one that waits for approval, is planned, or a draft isn't going out", [waiting, planned, draft].every((a) => a.data?.goingOut === false && !a.later.length), [waiting, planned, draft]);
  const edited = await answerOf(() => updatePost(draft.data!.id, data("Draft, now")));
  check("Post now on a draft: the same", edited.data?.goingOut && edited.data.id === draft.data!.id && !sentTimes("Draft, now") && edited.later.length === 1, edited);
  const sweep = await publishDueTargets();
  await edited.later[0]();
  check("...and when the publisher was quicker, it isn't sent again", sweep.published === 1 && sentTimes("Draft, now") === 1 && (await statusOf(edited.data!.id)) === "PUBLISHED", [sweep, sent]);
  const held = await answerOf(() => updatePost(waiting.data!.id, data("Waiting, now")));
  check("Post now on one that waits for approval: it isn't going out", held.data?.goingOut === false && !held.later.length && (await statusOf(waiting.data!.id)) === "SCHEDULED", held);

  console.log("\nPost now on a post that was approved, or didn't need it");
  await new Promise<void>((ready) => storage.listen(0, "127.0.0.1", ready));
  Object.assign(process.env, {
    MEDIA_DISK_ENDPOINT: `http://127.0.0.1:${(storage.address() as AddressInfo).port}`, MEDIA_DISK_INTERNAL_ENDPOINT: "", MEDIA_DISK_BUCKET: "media",
    MEDIA_DISK_ACCESS_KEY_ID: "test", MEDIA_DISK_SECRET_ACCESS_KEY: "test", MEDIA_DISK_PUBLIC_URL: "https://files.test",
  });
  const youtube = await account("YOUTUBE");
  /** A planned video for YouTube, that someone has approved. */
  const approved = async (body: string) => {
    written = Date.now() - HOUR;
    const storageKey = `posts/${randomUUID()}.mp4`;
    const video = (extra: Partial<PostInput>) =>
      data(body, { accountIds: [youtube.id], title: "Video", media: [{ type: "VIDEO", url: `https://files.test/${storageKey}`, storageKey }], approvalMode: "approve", ...extra });
    const { id } = (await answerOf(() => savePost(video({ action: "schedule", scheduledAt: tomorrow })))).data!;
    const { error } = await answerOf(async () => setApproval(id, "APPROVED", (await contentHash(id))!));
    if (error) throw new Error(error);
    const change = (data: Parameters<typeof prisma.post.update>[0]["data"]) => prisma.post.update({ where: { id }, data });
    /** Post now, from the composer. */
    const press = async (extra: Partial<PostInput> = {}, by = user) => {
      const { result, later } = await inRequest(() => updatePost(id, video(extra)), by);
      const { status, approval } = await prisma.post.findUniqueOrThrow({ where: { id } });
      return [result.ok ? (result.data.goingOut ? "going out" : "not yet") : result.error, status, approval, later.length].join();
    };
    return { change, press };
  };
  const NOT_YET = "not yet,SCHEDULED,PENDING,0";
  const replanned = await approved("Planned again");
  const otherTime = await replanned.press({ action: "schedule", scheduledAt: new Date(Date.now() + 48 * HOUR).toISOString() });
  const otherText = await replanned.press({ action: "schedule", scheduledAt: tomorrow, body: "Other words" });
  check("planned for another time it stays approved, with another text it doesn't", otherTime === "not yet,SCHEDULED,APPROVED,0" && otherText === NOT_YET, [otherTime, otherText]);
  const same = await (await approved("Same")).press();
  check("nothing has changed: it's going out", same === "going out,PUBLISHING,APPROVED,1", same);
  const reworded = await (await approved("Reworded")).press({ body: "Other words" });
  check("another text: it waits for a new approval", reworded === NOT_YET, reworded);
  const swapped = await approved("Swapped");
  written = Date.now() + HOUR;
  const otherFile = await swapped.press();
  check("another file in the same place: the same", otherFile === NOT_YET, otherFile);
  const old = await approved("From the API, before there were approvals");
  await old.change({ idempotencyKey: randomUUID(), requiresApproval: false, approvedHash: null });
  const direct = await old.press({ approvalMode: "direct" });
  check("a video for YouTube that came through the API: the same", direct === NOT_YET, direct);
  const assistants = await approved("From an AI assistant");
  await assistants.change({ createdVia: "connector", requiresApproval: false, approvedHash: null });
  const colleague = await assistants.press({ approvalMode: "direct" }, { ...user, youtubeRuleExempt: true });
  check("...also when a colleague presses it who may send theirs at once", colleague === NOT_YET, colleague);
  const doubtful = await approved("Doubtful");
  meanwhile = () => {
    meanwhile = () => {};
    return doubtful.change({ approval: "CHANGES_REQUESTED", approvedHash: null });
  };
  const changesAsked = await doubtful.press();
  check("someone asks for changes at that moment: it isn't going out, and still says so", changesAsked === "not yet,SCHEDULED,CHANGES_REQUESTED,0", changesAsked);

  console.log("\na planned post is saved or moved at the moment the publisher takes it");
  await prisma.post.deleteMany();
  const picture = () => {
    const storageKey = `posts/${randomUUID()}.jpg`;
    return [{ type: "IMAGE" as const, url: `https://files.test/${storageKey}`, storageKey }]; // so Cue has to ask storage about it
  };
  const seen = async (id: string) => {
    const { body, status, media, targets } = await prisma.post.findUniqueOrThrow({ where: { id }, include: { media: true, targets: true } });
    return `${body},${media.length},${status},${targets.map((t) => t.status)}`;
  };
  for (const action of ["now", "schedule", "draft"] as const) {
    sent = [];
    const { id } = await post(action, "SCHEDULED", ["SCHEDULED"]);
    meanwhile = () => {
      meanwhile = () => {};
      return publishDueTargets();
    };
    const late = await answerOf(() => updatePost(id, data("Saved too late", { action, media: picture(), scheduledAt: action === "schedule" ? tomorrow : undefined })));
    for (const task of late.later) await task();
    check(`it was out when it was saved (${action}): refused, nothing has changed, and it went out once`, late.error === "This post is being published right now and can't be edited." &&
      sent.join() === action && (await seen(id)) === `${action},0,PUBLISHED,PUBLISHED`, [late, sent, await seen(id)]);
  }
  // The database takes its time with this one, so the second save comes while the first isn't done.
  await prisma.$executeRaw`
    CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF (SELECT "body" FROM "Post" WHERE "id" = OLD."postId") = 'Shared' THEN PERFORM pg_sleep(0.3); END IF;
      RETURN OLD;
    END $$`;
  await prisma.$executeRaw`CREATE TRIGGER slow BEFORE DELETE ON "PostTarget" FOR EACH ROW EXECUTE FUNCTION slow()`;
  const shared = await post("Shared", "SCHEDULED", ["SCHEDULED"]);
  let saving = 0;
  meanwhile = () => {
    saving++;
    return until(() => saving === 2);
  };
  const both = await Promise.all(["One", "Two"].map((text) =>
    answerOf(() => updatePost(shared.id, data(text, { action: "schedule", scheduledAt: tomorrow, media: picture() })))));
  meanwhile = () => {};
  check("two people save it at the same moment: both are saved, one after the other", both.every((a) => !a.error) && /^(One|Two),1,SCHEDULED,SCHEDULED$/.test(await seen(shared.id)), [both, await seen(shared.id)]);
  sent = [];
  const underWay = await post("On its way", "SCHEDULED", ["SCHEDULED"]);
  let arrive: (() => void) | undefined;
  whileSending = () => new Promise<void>((done) => (arrive = done));
  let run: Promise<unknown> | undefined;
  meanwhile = () => {
    meanwhile = () => {};
    run = publishDueTargets();
    return until(() => arrive);
  };
  const tooLate = await answerOf(() => updatePost(underWay.id, data("Saved too late", { media: picture() })));
  const wasMoved = await answerOf(() => reschedulePost(underWay.id, tomorrow));
  whileSending = () => {};
  arrive?.();
  await run;
  check("it was on its way: the same, and it can't be moved either", /^This post is being published right now/.test(tooLate.error) && /can't be moved/.test(wasMoved.error) &&
    sent.join() === "On its way" && (await seen(underWay.id)) === "On its way,0,PUBLISHED,PUBLISHED", [tooLate, wasMoved, sent, await seen(underWay.id)]);
  const begun = await post("Begun", "SCHEDULED", ["PUBLISHED", "SCHEDULED"]);
  const movedLate = await answerOf(() => reschedulePost(begun.id, tomorrow));
  const { scheduledAt } = await prisma.post.findUniqueOrThrow({ where: { id: begun.id } });
  check("one account has it already: it can't be moved, or the other one would get it another day", /can't be moved/.test(movedLate.error) && scheduledAt! < new Date(), [movedLate, scheduledAt]);

  console.log("\ntrying again");
  sent = [];
  await prisma.post.deleteMany();
  const half = await post("Half", "PARTIAL", ["PUBLISHED", "FAILED"]);
  const retry = await answerOf(() => retryPost(half.id));
  const trying = await now(half.id);
  check("answered at once: the failed account is waiting, with new tries", !retry.error && trying.status === "PUBLISHING" && !sent.length && trying.targets.some((t) => t.status === "SCHEDULED" && !t.attempts && !t.error), [retry, trying]);
  const again = await answerOf(() => retryPost(half.id));
  check("a page that still shows it as failed can't start it twice", /^Only posts that failed can be tried again/.test(again.error) && !again.later.length, again);
  await retry.later[0]();
  check("it is sent to the failed account only", sentTimes("Half") === 1 && (await statusOf(half.id)) === "PUBLISHED", sent);
  const twice = await post("Twice", "FAILED", ["FAILED"]);
  const clicks = [await inRequest(() => publishPostNow(twice.id)), await inRequest(() => publishPostNow(twice.id))];
  await Promise.all([...clicks.map(({ later }) => later[0]()), publishDueTargets()]);
  check("two clicks and the publisher at the same moment: it goes out once", sentTimes("Twice") === 1 && (await statusOf(twice.id)) === "PUBLISHED", sent);
  const doubted = await post("Doubted", "FAILED", ["FAILED"]);
  const { later } = await inRequest(() => publishPostNow(doubted.id));
  await prisma.post.update({ where: { id: doubted.id }, data: { approval: "PENDING" } });
  await later[0]();
  check("the approval is taken back before it was sent: it waits, and can be approved again", !sentTimes("Doubted") && (await statusOf(doubted.id)) === "SCHEDULED", await now(doubted.id));
  const lost = await post("Lost", "PUBLISHING", ["PUBLISHED"]);
  await sendDuePost(lost.id);
  check("another run was quicker: the post says how that went", (await statusOf(lost.id)) === "PUBLISHED");

  console.log("\nan account is disconnected");
  const on = [await account(), await account()];
  const of = {
    "waited for it": await post("Only there", "PUBLISHING", ["SCHEDULED"], { on }),
    "waited for it, and is live elsewhere": await post("There too", "PUBLISHING", ["SCHEDULED", "PUBLISHED"], { on }),
    "is live there, and nobody has written that yet": await post("Out", "PUBLISHING", ["PUBLISHED"], { on }),
    "the same, and it failed elsewhere": await post("Half out", "PUBLISHING", ["PUBLISHED", "FAILED"], { on }),
    "was cut off": await post("On its way", "PUBLISHING", ["PROCESSING"], { on }),
    "can't be written": await post("Stubborn", "PUBLISHING", ["SCHEDULED"], { on }),
  };
  await prisma.$executeRaw`
    CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`;
  await prisma.$executeRaw`CREATE TRIGGER refuse BEFORE UPDATE ON "Post" FOR EACH ROW WHEN (NEW."body" = 'Stubborn') EXECUTE FUNCTION refuse()`;
  const claimed = (claimedAt: Date) => prisma.postTarget.updateMany({ where: { postId: of["was cut off"].id }, data: { claimedAt } });
  const isThere = async () => (await prisma.socialAccount.count({ where: { id: on[0].id } })) === 1;
  await claimed(minutesAgo(9));
  const early = await answerOf(() => disconnectAccount(on[0].id));
  check("while a post is on its way to it: refused, with the reason", /^A post is being published to this account right now/.test(early.error) && (await isThere()), early);
  const foreign = await inRequest(() => disconnectAccount(on[0].id), other.user);
  check("by someone of another workspace: refused", !foreign.result.ok && foreign.result.error === "Account not found." && (await isThere()), foreign);
  await claimed(minutesAgo(11));
  const parted = await answerOf(() => disconnectAccount(on[0].id));
  check("an upload that was cut off doesn't prevent it, and Google hears about it", !parted.error && !(await isThere()) && parted.later.length === 1, parted);
  const left = Object.fromEntries(await Promise.all(Object.entries(of).map(async ([what, { id }]) => [what, await statusOf(id)])));
  check("...and each post says how it went, one that the database refuses doesn't stop that", Object.values(left).join() === "FAILED,PUBLISHED,PUBLISHED,PARTIAL,FAILED,PUBLISHING", left);

  sent = [];
  await prisma.post.deleteMany();
  const trio = [await account(), await account(), await account()];
  const withApproval = async (body: string, status: PostStatus, targets: TargetStatus[], approvedHash?: string) => {
    const { id } = await post(body, status, targets, { on: trio });
    return prisma.post.update({ where: { id }, data: { requiresApproval: true, approvedHash: approvedHash ?? (await contentHash(id)) } });
  };
  const forAll = await withApproval("Approved", "SCHEDULED", ["SCHEDULED", "SCHEDULED", "SCHEDULED"]);
  const begunAlready = await withApproval("Approved, and begun", "PUBLISHING", ["SCHEDULED", "PUBLISHED", "SCHEDULED"]);
  const rewritten = await withApproval("Rewritten since", "SCHEDULED", ["SCHEDULED", "SCHEDULED", "SCHEDULED"], "of what was approved");
  const goodbye = await answerOf(() => disconnectAccount(trio[0].id));
  await publishDueTargets();
  check("a post that was approved with it goes out to the others, also when it had begun", !goodbye.error && sentTimes("Approved") === 2 && sentTimes("Approved, and begun") === 1 &&
    (await statusOf(forAll.id)) === "PUBLISHED" && (await statusOf(begunAlready.id)) === "PUBLISHED", [goodbye, sent, await now(forAll.id), await now(begunAlready.id)]);
  check("...but not one that has changed since", !sentTimes("Rewritten since") && (await prisma.post.findUniqueOrThrow({ where: { id: rewritten.id } })).approval === "PENDING", sent);

  console.log("\nseveral at once");
  sent = [];
  await prisma.post.deleteMany();
  // The first two can't be sent, and have to give their place back.
  const many = [];
  for (const body of ["Broken", "Broken", "0", "1", "2", "3", "4"]) many.push(await post(body, "PUBLISHING", ["SCHEDULED"], { file: "VIDEO" }));
  const sending = Promise.all(many.map(({ id }) => sendDuePostAfterResponse(id)));
  await until(() => loading.length === 2);
  const text = await post("Text", "PUBLISHING", ["SCHEDULED"]);
  await sendDuePostAfterResponse(text.id);
  check("a text goes out while two videos are on their way", (await statusOf(text.id)) === "PUBLISHED" && loading.length === 2, [await now(text.id), loading.length]);
  const instagram = await account("INSTAGRAM");
  const small = [
    await post("Picture", "PUBLISHING", ["SCHEDULED"], { file: "IMAGE" }),
    await post("Reel", "PUBLISHING", ["SCHEDULED"], { file: "VIDEO", on: [instagram] }),
    await post("Only the Reel is left", "PUBLISHING", ["PUBLISHED", "SCHEDULED"], { file: "VIDEO", on: [accounts[0], instagram] }),
  ];
  const paper = await post("Paper", "PUBLISHING", ["SCHEDULED"], { file: "DOCUMENT" });
  const tries = async (posts: { id: string }[]) => (await Promise.all(posts.map(({ id }) => now(id)))).map(({ targets }) => targets.reduce((sum, t) => sum + t.attempts, 0)).join();
  const rest = Promise.all([paper, ...small].map(({ id }) => sendDuePostAfterResponse(id)));
  await until(async () => (await tries(small)) === "1,1,1");
  check("...and so do a picture, and a video that Instagram fetches itself", (await tries(small)) === "1,1,1" && loading.length === 2, [await tries(small), loading.length]);
  await wait(150);
  check("...but not a document", (await tries([paper])) === "0", await now(paper.id));
  let most = loading.length;
  while (asked.length < 5 || loading.length) {
    const before = asked.length;
    loading.shift()?.();
    if (before < 5) await until(() => asked.length > before);
    if (asked.length === before && before < 5) break;
    most = Math.max(most, loading.length);
  }
  await Promise.race([Promise.all([sending, rest]), wait(5_000)]);
  check("seven posts with a video: two at a time", most === 2, most);
  check("...and each gets its turn, once, the document as well", [...asked].sort().join() === "0,1,2,3,4" && (await tries([paper])) === "1", [asked, await now(paper.id)]);
  asked = [];
  loading = [];
  const three = [];
  for (const body of ["5", "6", "7"]) three.push(await post(body, "PUBLISHING", ["SCHEDULED"], { file: "VIDEO" }));
  const next = Promise.all(three.map(({ id }) => sendDuePostAfterResponse(id)));
  await until(() => loading.length === 2);
  await wait(150);
  check("...the next time as well", loading.length === 2, loading.length);
  for (let i = 0; i < 3; i++) {
    await until(() => loading.length);
    loading.shift()?.();
  }
  await Promise.race([next, wait(5_000)]);

  console.log("\na post isn't approved any more, and part of it is out or on its way");
  sent = [];
  await prisma.post.deleteMany();
  const changed = async (body: string, status: PostStatus, targets: TargetStatus[]) => {
    const { id } = await post(body, status, targets);
    return prisma.post.update({ where: { id }, data: { requiresApproval: true, approvedHash: "of what was approved" } });
  };
  const partlyOut = {
    "it changed": await changed("1", "PUBLISHING", ["PUBLISHED", "SCHEDULED"]),
    "it changed, and was planned": await changed("2", "SCHEDULED", ["PUBLISHED", "SCHEDULED"]),
    "someone asked for changes as it began to go out": await post("3", "PUBLISHING", ["PUBLISHED", "SCHEDULED"], { approval: "CHANGES_REQUESTED" }),
    "the same, and Cue was killed before it wrote that": await post("4", "SCHEDULED", ["PUBLISHED", "SCHEDULED"], { approval: "CHANGES_REQUESTED" }),
  };
  const refusedOnce = await changed("8", "PUBLISHING", ["PUBLISHED", "SCHEDULED", "FAILED"]);
  const cutOff = await post("5", "PUBLISHING", ["PROCESSING", "SCHEDULED"], { approval: "PENDING" });
  await prisma.postTarget.updateMany({ where: { postId: cutOff.id, status: "PROCESSING" }, data: { claimedAt: minutesAgo(21) } });
  const elsewhere = await changed("6", "PUBLISHING", ["PROCESSING", "SCHEDULED"]);
  const unasked = await post("7", "SCHEDULED", ["SCHEDULED"], { approval: "PENDING" });
  await publishDueTargets();
  const REASON = `PUBLISHED 0 null,FAILED ${MAX_ATTEMPTS} Not sent, because the post isn't approved any more. Duplicate it in the calendar to send it here.`;
  const says = async (id: string) => {
    const { status, targets } = await now(id);
    return `${status}: ${targets.map((t) => `${t.status} ${t.attempts} ${t.error}`)}`;
  };
  for (const [what, { id }] of Object.entries(partlyOut)) {
    check(`${what}: the other account doesn't get it and says why, for good, so the email about failed posts names it`, (await says(id)) === `PARTIAL: ${REASON}`, await says(id));
  }
  check("...and one where it had failed keeps its own reason", (await says(refusedOnce.id)) === `PARTIAL: ${REASON},FAILED 3 LinkedIn said no.`, await says(refusedOnce.id));
  check("none has it, and the only upload was cut off: it waits, and can be approved again", (await statusOf(cutOff.id)) === "SCHEDULED", await now(cutOff.id));
  check("another run is sending it to one account: nothing is decided yet", (await says(elsewhere.id)) === "PUBLISHING: PROCESSING 1 null,SCHEDULED 0 null", await now(elsewhere.id));
  await prisma.postTarget.updateMany({ where: { postId: elsewhere.id, status: "PROCESSING" }, data: { status: "PUBLISHED", attempts: 0 } });
  await rollUpPostStatus(elsewhere.id);
  check("...when that one has it, the other doesn't get it", (await says(elsewhere.id)) === `PARTIAL: ${REASON}`, await says(elsewhere.id));
  check("nothing was sent for any of these", !sent.length, sent);
  const told = await refusal(elsewhere.id);
  check("Retry says what to do", told === "409 This post isn't approved any more, and part of it is out. Duplicate it in the calendar to send it to the other accounts.", told);
  const copyOf = async (id: string) => {
    const { data, error } = await answerOf(() => duplicatePost(id));
    if (!data) return error;
    const { status, approval, targets } = await prisma.post.findUniqueOrThrow({ where: { id: data.id }, include: { targets: { orderBy: { accountId: "asc" } } } });
    await prisma.post.delete({ where: { id: data.id } });
    return `${status} ${approval} for ${targets.map((t) => accounts.findIndex((a) => a.id === t.accountId))}, ${data.forTheRest ? "the rest" : "all"}`;
  };
  const copies = [await copyOf(elsewhere.id), await copyOf(refusedOnce.id), await copyOf((await post("9", "PUBLISHED", ["PUBLISHED", "PUBLISHED"])).id), await copyOf((await post("10", "PARTIAL", ["PUBLISHED"])).id)];
  check("...and a copy is for the accounts that didn't get it", copies.join() === "DRAFT PENDING for 1, the rest,DRAFT PENDING for 1,2, the rest,DRAFT APPROVED for 0,1, all,DRAFT APPROVED for 0, all", copies);
  process.env.PLATFORM_ADMIN_EMAILS = user.email;
  const failedTarget = async (postId: string) => (await prisma.postTarget.findFirstOrThrow({ where: { postId, status: "FAILED" } })).id;
  const { result: support } = await inRequest(async () => retryTarget(await failedTarget(elsewhere.id)), user);
  check("support hears why it can't try again", !support.ok && /isn't approved any more, and part of it is out/.test(support.error), support);
  const halted = await post("11", "PUBLISHING", ["PUBLISHED", "PROCESSING"], { approval: "PENDING" });
  await prisma.postTarget.updateMany({ where: { postId: halted.id, status: "PROCESSING" }, data: { claimedAt: minutesAgo(11) } });
  const [cutUpload] = await prisma.postTarget.findMany({ where: { postId: halted.id, status: "PROCESSING" } });
  const { result: letGo } = await inRequest(() => releaseStuckTarget(cutUpload.id), user);
  check("...and that what it releases isn't sent", letGo.ok && /doesn't send it/.test(letGo.message ?? "") && (await says(halted.id)) === `PARTIAL: ${REASON}`, [letGo, await says(halted.id)]);
  const stalledToo = await Promise.all((["PENDING", "APPROVED"] as const).map((approval) => post("12", "PUBLISHING", ["PROCESSING"], { approval })));
  const toRelease = { postId: { in: stalledToo.map((p) => p.id) } };
  await prisma.postTarget.updateMany({ where: toRelease, data: { claimedAt: minutesAgo(11) } });
  const ids = (await prisma.postTarget.findMany({ where: toRelease })).map((t) => t.id);
  const { result: several } = await inRequest(() => bulkTargetAction("release", ids), user);
  check("...the same for several at once", several.ok && several.message === "Released 2 of 2. The publisher picks them up within 5 minutes, except what isn't approved any more.", several);
  await prisma.post.deleteMany({ where: { body: "12" } });
  const canBeApproved = [cutOff.id, unasked.id].sort().join();
  const { result: counted } = await inRequest(async () => ({
    queue: (await loadQueue(user.workspaceId)).awaiting,
    dashboard: (await getDashboardStats()).pending,
    calendar: (await getCalendarPosts(minutesAgo(600), new Date(), { clients: [], platforms: [], statuses: ["APPROVAL"] })).map((p) => p.id).sort().join(),
  }), user);
  check("the screens ask for an approval of the two that can still get one", counted.queue === 2 && counted.dashboard === 2 && counted.calendar === canBeApproved, counted);

  console.log("\nthe publisher comes by");
  sent = [];
  await prisma.post.deleteMany();
  const all = [await post("First", "SCHEDULED", ["SCHEDULED"]), await post("Broken", "SCHEDULED", ["SCHEDULED"]), await post("Last", "SCHEDULED", ["SCHEDULED"])];
  await publishDueTargets();
  const after = await Promise.all(all.map(({ id }) => statusOf(id)));
  check("a post that the database refuses doesn't stop the others", sent.sort().join() === "First,Last" && after.join() === "PUBLISHED,SCHEDULED,PUBLISHED", [sent, after]);
  sent = [];
  const forTwo = await post("Two accounts", "PUBLISHING", ["SCHEDULED", "SCHEDULED"]);
  whileSending = () => rollUpPostStatus(forTwo.id);
  await publishDueTargets();
  whileSending = () => {};
  check("its status is worked out while it is sent to one account: the same run sends it to the other", sentTimes("Two accounts") === 2 && (await statusOf(forTwo.id)) === "PUBLISHED", sent);
  sent = [];
  await prisma.post.deleteMany();
  const firstUp = await post("First", "PUBLISHING", ["SCHEDULED"]);
  const trouble = await post("refused", "PUBLISHING", ["SCHEDULED"]);
  await prisma.postTarget.updateMany({ where: { postId: trouble.id }, data: { attempts: 1 } });
  whileSending = () => {
    whileSending = () => {};
    return sendDuePost(trouble.id);
  };
  await publishDueTargets();
  const between = (await now(trouble.id)).targets[0];
  check("another run has tried a post since this one read it: this one leaves it alone", sentTimes("First") === 1 && (await statusOf(firstUp.id)) === "PUBLISHED" &&
    sentTimes("refused") === 1 && `${between.status} ${between.attempts}` === "SCHEDULED 2", [sent, between]);
  await publishDueTargets();
  check("...so its last try ends as failed, and isn't lost", (await statusOf(trouble.id)) === "FAILED" && !(await answerOf(() => retryPost(trouble.id))).error, await now(trouble.id));
  sent = [];
  const stalled = await post("Stalled", "PUBLISHING", ["PROCESSING"]);
  await prisma.postTarget.updateMany({ where: { postId: stalled.id }, data: { attempts: MAX_ATTEMPTS, claimedAt: minutesAgo(11) } });
  const target = await prisma.postTarget.findFirstOrThrow({ where: { postId: stalled.id } });
  const { result: released } = await inRequest(() => releaseStuckTarget(target.id), user);
  await publishDueTargets();
  check("support releases one that was cut off in its last try: it goes out", released.ok && sentTimes("Stalled") === 1 && (await statusOf(stalled.id)) === "PUBLISHED", [released, await now(stalled.id)]);
  sent = [];
  await prisma.post.deleteMany();
  // A run that sent some posts was killed before it wrote how that went.
  const leftBehind = {
    "is out": await post("Out", "PUBLISHING", ["PUBLISHED"]),
    "was planned, and is out in one place only": await post("Planned", "SCHEDULED", ["PUBLISHED", "FAILED"]),
    "has no account any more": await post("Orphan", "PUBLISHING", []),
    "is planned, and has none either": await post("Planned orphan", "SCHEDULED", []),
    "can't be written": await post("Stubborn", "PUBLISHING", ["PUBLISHED"]),
    "was cut off in its first try": await post("Again", "PUBLISHING", ["PROCESSING"]),
    "was cut off in its last try": await post("Never again", "PUBLISHING", ["PROCESSING"]),
    "is being sent by another run": await post("On its way", "PUBLISHING", ["PROCESSING"]),
  };
  const cut = (what: keyof typeof leftBehind, minutes: number, attempts: number) =>
    prisma.postTarget.updateMany({ where: { postId: leftBehind[what].id }, data: { claimedAt: minutesAgo(minutes), attempts } });
  await cut("was cut off in its first try", 21, 1);
  await cut("was cut off in its last try", 21, 3);
  await cut("is being sent by another run", 19, 1);
  await publishDueTargets();
  const then = Object.fromEntries(await Promise.all(Object.entries(leftBehind).map(async ([what, { id }]) => [what, await statusOf(id)])));
  check("what a killed run left behind says how it went, or is sent again", Object.values(then).join() === "PUBLISHED,PARTIAL,FAILED,SCHEDULED,PUBLISHING,PUBLISHED,FAILED,PUBLISHING" && sent.join() === "Again", [then, sent]);

  console.log("\nhow a post stands");
  const theirs = await prisma.post.create({ data: { clientId: other.client.id, authorId: other.user.id, body: "Theirs", status: "FAILED" } });
  const split = await post("Split", "PARTIAL", ["PUBLISHED", "FAILED"]);
  const ask = async (ids: string[]) => {
    const { result } = await inRequest(() => status(new NextRequest(`http://localhost/api/posts/status?ids=${ids}`)), user);
    return { headers: result.headers, ...((await result.json()) as StatusAnswer) };
  };
  await prisma.post.update({ where: { id: split.id }, data: { approval: "PENDING" } });
  const { headers, workspaceId, posts } = await ask([split.id, theirs.id, "nothing"]);
  check("the screens hear the status of each account, with the reason", posts.length === 1 && posts[0].status === "PARTIAL" && posts[0].targets.map((t) => `${t.status} ${t.error}`).sort().join() === "FAILED LinkedIn said no.,PUBLISHED null", posts);
  check("...and whether it has to be approved again", posts[0]?.approval === "PENDING", posts);
  check("...of the posts of their own workspace only, and which one that is", posts.every((p) => p.id === split.id) && workspaceId === user.workspaceId, [posts, workspaceId]);
  check("...and nothing in between keeps the answer", headers.get("cache-control") === "private, no-store", headers);

  console.log("\nCue is told to stop");
  sent = [];
  await prisma.post.deleteMany();
  // cue-deploy asks the database first. If the question didn't fit it any more, that would count as "nothing is going out".
  const question = /-Atqc "(select count[^]+?)" 2>/.exec(readFileSync("ops/oracle-vm/cue-deploy", "utf8"))![1].replaceAll('\\"', '"');
  const goingOut = async (oldCopyLiveSince: Date) => {
    const since = oldCopyLiveSince.toISOString().slice(0, 19).replace("T", " ");
    return Number((await prisma.$queryRawUnsafe<{ count: bigint }[]>(question.replace("$1", since)))[0].count);
  };
  for (const [state, minutes] of [["PROCESSING", 5], ["PROCESSING", 21], ["PUBLISHED", 1]] as const) {
    const { id } = await post(`${state} since ${minutes} minutes`, "PUBLISHING", [state, "SCHEDULED"]);
    await prisma.postTarget.updateMany({ where: { postId: id, status: state }, data: { claimedAt: minutesAgo(minutes) } });
  }
  const answers = [await goingOut(minutesAgo(600)), await goingOut(minutesAgo(3))];
  check("before that, a deploy sees the posts that the old copy is sending, and no others", answers.join() === "1,0", answers);
  await prisma.post.deleteMany();
  const due = await post("Due", "PUBLISHING", ["SCHEDULED"]);
  const live = await post("Live", "PUBLISHED", ["PUBLISHED"]);
  await prisma.post.update({ where: { id: live.id }, data: { firstComment: "First!" } });
  await prisma.postTarget.updateMany({ where: { postId: live.id }, data: { platform: "YOUTUBE", externalPostId: "video", publishedAt: new Date(Date.now() - HOUR) } });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    // Once told, it stays stopped: so each signal gets a publisher of its own.
    const file = require.resolve("@/lib/publish");
    delete require.cache[file];
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const cue = require(file) as typeof import("@/lib/publish");
    process.emit(signal);
    await cue.sendDuePostAfterResponse(due.id);
    await cue.publishDueTargets();
    const kept = await now(due.id);
    check(`${signal}: it starts no other post, the next copy of Cue sends it`, !sent.length && kept.status === "PUBLISHING" && kept.targets[0].status === "SCHEDULED" && !kept.targets[0].attempts, [sent, kept]);
    const { commentAttempts } = await prisma.postTarget.findFirstOrThrow({ where: { postId: live.id } });
    check("...and no first comment", commentAttempts === 0, commentAttempts);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.log("  FAIL", e);
  process.exit(1);
});
