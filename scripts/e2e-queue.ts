/*
 * What the Queue loads (src/lib/queue.ts), and the API's post list
 * (GET /api/v1/posts). Calls both directly, against a THROWAWAY local
 * Postgres:
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:55432/cue_test \
 *   TOKEN_ENC_KEY=<64 hex> npx tsx scripts/e2e-queue.ts
 * The page itself is tested in test/browser.py, and the fingerprint of its
 * cards in e2e-approvals.ts.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { generateApiKey } from "@/lib/api";
import { searchText } from "@/lib/post-filters";
import { loadQueue } from "@/lib/queue";
import { GET as listPosts } from "@/app/api/v1/posts/route";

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

const HOUR = 3_600_000;
const START = Date.now() - 1000 * HOUR;
const hours = (n: number) => new Date(START + n * HOUR);
const ids = (posts: { id: string }[]) => posts.map((p) => p.id);
const same = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((x, i) => x === b[i]);

async function newWorkspace(name: string) {
  const { id } = await prisma.workspace.create({ data: { name, plan: "AGENCY" } });
  const user = await prisma.user.create({
    data: { email: `${name}@test.local`, role: "ADMIN", workspaceId: id, memberships: { create: { workspaceId: id, role: "ADMIN" } } },
  });
  const { key, prefix, hash } = generateApiKey();
  await prisma.apiKey.create({ data: { name: "test", prefix, hash, userId: user.id, workspaceId: id } });
  const newClient = (clientName: string) => prisma.client.create({ data: { name: clientName, workspaceId: id } });
  const addPosts = (clientId: string, posts: Omit<Prisma.PostCreateManyInput, "clientId" | "authorId">[]) =>
    prisma.post.createMany({ data: posts.map((p) => ({ ...p, clientId, authorId: user.id })) });
  return { id, auth: `Bearer ${key}`, newClient, addPosts };
}

async function main() {
  const [{ db }] = await prisma.$queryRaw<{ db: string }[]>`select current_database() as db`;
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "") || !db.includes("test")) {
    throw new Error(`Refusing to run against ${db}: needs a local database with "test" in its name.`);
  }

  // ---- Setup ----
  const ws = await newWorkspace("queue");
  const bakery = await ws.newClient("Bakery");
  const mill = await ws.newClient("Old Mill");
  // Made in the opposite order from how they went out, and 9 to 11 in the same moment.
  await ws.addPosts(bakery.id, Array.from({ length: 60 }, (_, i) => {
    const n = i > 9 && i <= 11 ? 9 : i;
    return { body: `Loaf ${i}`, title: `Loaf ${i}`, status: "PUBLISHED", scheduledAt: hours(n), createdAt: hours(-n) };
  }));
  await ws.addPosts(bakery.id, [
    { body: "Loaf without a date", status: "PUBLISHED", createdAt: hours(-100) },
    { body: "A draft", status: "DRAFT", createdAt: hours(-500) },
    { body: "Waiting", status: "SCHEDULED", approval: "PENDING", scheduledAt: hours(2000), createdAt: hours(-501) },
    { body: "Going out", status: "PUBLISHING", createdAt: hours(-502) },
    { body: "Half out", status: "PARTIAL", approval: "PENDING", scheduledAt: hours(1), createdAt: hours(-503) },
  ]);
  const old = ["100% wool socks", "100 percent wool", "under_score", "underscore", "back\\slash", "backslash"];
  await ws.addPosts(mill.id, [
    ...old.map((body, i) => ({ body, status: "PUBLISHED" as const, scheduledAt: hours(-200 - i), createdAt: hours(-200 - i) })),
    { body: "Didn't go out", status: "FAILED", approval: "CHANGES_REQUESTED", scheduledAt: hours(2), createdAt: hours(-504) },
  ]);
  const elsewhere = await newWorkspace("elsewhere");
  const stranger = await elsewhere.newClient("Old Mill");
  await elsewhere.addPosts(stranger.id, Array.from({ length: 3 }, (_, i) => ({ body: "Loaf elsewhere", status: "PUBLISHED", scheduledAt: hours(900 + i), createdAt: hours(900 + i) })));
  await elsewhere.addPosts(stranger.id, [{ body: "A draft elsewhere", status: "DRAFT", createdAt: hours(903) }]);
  const account = await prisma.socialAccount.create({
    data: { clientId: bakery.id, platform: "LINKEDIN", externalId: "li", displayName: "Bakery", accessToken: "the-access-token", refreshToken: "the-refresh-token" },
  });

  const all = await prisma.post.findMany({ where: { client: { workspaceId: ws.id } } });
  await prisma.postTarget.createMany({ data: all.map((p) => ({ postId: p.id, accountId: account.id, platform: "LINKEDIN" })) });
  const newestFirst = all.toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
  const open = newestFirst.filter((p) => p.status !== "PUBLISHED");
  // As the list sorts them: one without a date comes first, and at the same time the newest does.
  const wentOut = (p: { scheduledAt: Date | null }) => p.scheduledAt?.getTime() ?? Number.MAX_VALUE;
  const published = newestFirst.filter((p) => p.status === "PUBLISHED").sort((a, b) => wentOut(b) - wentOut(a));

  console.log("the Queue");
  const queue = await loadQueue(ws.id);
  check("every post that isn't published is there, however old", open.length === 5 && same(ids(queue.posts.slice(0, 5)), ids(open)), queue.posts.slice(0, 5));
  check("and the 50 that went out last, latest first", same(ids(queue.posts.slice(5)), ids(published.slice(0, 50))), queue.posts.slice(5).map((p) => p.body));
  check("without a search nothing more is looked for", queue.search === "" && queue.moreMatches === 0, queue.moreMatches);
  check("the counts are of every post, loaded or not", JSON.stringify(queue.counts) ===
    JSON.stringify({ ALL: 72, DRAFT: 1, SCHEDULED: 1, PUBLISHING: 1, PUBLISHED: 67, PARTIAL: 1, FAILED: 1 }), queue.counts);
  check("one is in review: nobody can approve what failed, or is partly out", queue.awaiting === 1, queue.awaiting);
  check("the accounts' names come along, their tokens don't", queue.posts.every((p) => p.targets[0].account.displayName === "Bakery") &&
    !/the-(access|refresh)-token/.test(JSON.stringify(queue)));
  const more = await loadQueue(ws.id, { published: 100 });
  check("asked for 100, it has the older ones too, after the same 50", same(ids(more.posts), ids([...open, ...published])));
  const asked = [undefined, NaN, -5, 0, 49, 77.9, 100, 500, 501, Infinity];
  const got = await Promise.all(asked.map(async (n) => (await loadQueue(ws.id, { published: n })).published));
  check("never fewer than 50 or more than 500, whatever is asked for", same(got, [50, 50, 50, 50, 50, 77, 100, 500, 500, 500]), got);
  const millOnly = await loadQueue(ws.id, { clientId: mill.id });
  check("with one client chosen: its posts, its counts", same(ids(millOnly.posts), ids([...open, ...published].filter((p) => p.clientId === mill.id))) &&
    millOnly.counts.ALL === 7 && millOnly.counts.PUBLISHED === 6 && millOnly.awaiting === 0, millOnly);
  const theirs = await loadQueue(ws.id, { clientId: stranger.id, search: "loaf" });
  check("another workspace's client has nothing here", theirs.posts.length === 0 && theirs.counts.ALL === 0);

  console.log("\nsearch");
  const usual = ids(queue.posts);
  /** What a search adds to the posts that are there anyway. */
  const found = async (search: string) => {
    const { posts } = await loadQueue(ws.id, { search });
    return same(ids(posts.slice(0, usual.length)), usual) ? posts.slice(usual.length).map((p) => p.body) : ["(the usual posts are gone)"];
  };
  check("an old post is found by a word in it", same(await found("WOOL Socks"), ["100% wool socks"]));
  check("and by its client's name", same(await found("old mill"), old), await found("old mill"));
  check("%, _ and \\ are ordinary characters", same(await found("100%"), ["100% wool socks"]) && same(await found("r_s"), ["under_score"]) &&
    same(await found("k\\s"), ["back\\slash"]));
  check("nothing is found elsewhere", same(await found("elsewhere"), []));
  const loaves = await loadQueue(ws.id, { search: "loaf" });
  check("one that finds too many says how many are missing, and shows none twice", loaves.moreMatches === 11 && same(ids(loaves.posts), usual), loaves.moreMatches);
  check("more of them come when asked for", (await loadQueue(ws.id, { search: "loaf", published: 100 })).moreMatches === 0);
  check("spaces around it don't count, nor what comes after 100 characters", (await loadQueue(ws.id, { search: " wool " })).search === "wool" &&
    searchText("x".repeat(150)).length === 100);
  const odd = ["\0", "a\0b", "\ud83d", `${"x".repeat(99)}\u{1f35e}`, `${"x".repeat(99)} y`];
  check("nothing typed breaks it", (await Promise.all(odd.map((text) => loadQueue(ws.id, { search: text })))).every((q) => q.counts.ALL === 72));
  check("and it reads the same a second time, or the list would keep asking", odd.every((text) => searchText(searchText(text)) === searchText(text)));

  console.log("\npublished posts that stay, however old");
  /** How often the Queue has this post. */
  const times = async (id: string, search = "") => ids((await loadQueue(ws.id, { search })).posts).filter((x) => x === id).length;
  const [late, covered] = published.slice(-2); // the first ones planned
  const undated = published.find((p) => !p.scheduledAt)!;
  check("(the Queue doesn't have the two oldest)", (await times(late.id)) === 0 && (await times(covered.id)) === 0);
  const wentOutAt = (publishedAt: Date) => prisma.postTarget.updateMany({ where: { postId: { in: [late.id, undated.id] } }, data: { publishedAt } });
  await wentOutAt(new Date());
  check("one that went out in the last day is there, whenever it was planned for", (await times(late.id)) === 1 && (await times(undated.id)) === 1);
  await prisma.mediaAsset.create({ data: { postId: covered.id, role: "COVER", type: "IMAGE", url: "http://localhost:3100/cover.png", storageKey: "cover.png" } });
  const channel = await prisma.socialAccount.create({ data: { clientId: mill.id, platform: "YOUTUBE", externalId: "yt", displayName: "Mill", accessToken: "x" } });
  const video = await prisma.postTarget.create({ data: { postId: covered.id, accountId: channel.id, platform: "YOUTUBE", status: "PUBLISHED" } });
  check("so is one whose thumbnail isn't on YouTube yet", (await times(covered.id)) === 1);
  const withA = await loadQueue(ws.id, { search: "a" });
  const matching = new Set(ids(published.filter((p) => p.clientId === bakery.id || p.body.includes("a"))));
  const here = ids(withA.posts).filter((id) => matching.has(id));
  check("a search shows neither twice, and what it says is missing adds up", new Set(ids(withA.posts)).size === withA.posts.length &&
    here.includes(late.id) && here.includes(covered.id) && here.length + withA.moreMatches === matching.size, [here.length, withA.moreMatches, matching.size]);
  await wentOutAt(new Date(Date.now() - 25 * HOUR));
  await prisma.postTarget.update({ where: { id: video.id }, data: { enhancedAt: new Date() } });
  check("a day later, and with the thumbnail on, they're with the other old ones", (await times(late.id)) === 0 && (await times(covered.id)) === 0 &&
    (await times(covered.id, "slash")) === 1);

  console.log("\na post that goes out while the Queue loads");
  const waiting = open.find((p) => p.body === "Waiting")!;
  // Holding the comments stops the Queue between its open posts and its published ones.
  const { loading } = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`LOCK TABLE "Comment" IN ACCESS EXCLUSIVE MODE`;
    const loading = loadQueue(ws.id);
    const stopped = () => prisma.$queryRaw<unknown[]>`select 1 from pg_locks where relation = '"Comment"'::regclass and not granted`;
    while (!(await stopped()).length) await new Promise((r) => setTimeout(r, 20));
    await prisma.post.update({ where: { id: waiting.id }, data: { status: "PUBLISHED", scheduledAt: new Date() } });
    return { loading };
  }, { timeout: 20_000 });
  const during = (await loading).posts.filter((p) => p.id === waiting.id);
  check("it is there once", during.length === 1, during.map((p) => p.status));
  const after = (await loadQueue(ws.id)).posts.filter((p) => p.id === waiting.id);
  check("and the next time among the published ones", after.length === 1 && after[0].status === "PUBLISHED");

  console.log("\nGET /api/v1/posts");
  const list = async (query = "", auth = ws.auth) => {
    const res = await listPosts(new Request(`http://localhost:3100/api/v1/posts?${query}`, { headers: { Authorization: auth } }));
    return { status: res.status, body: await res.json(), next: res.headers.get("x-next-cursor") };
  };
  /** Follows the cursor to the last page. */
  const pages = async (query: string) => {
    const found: string[] = [];
    for (let cursor = "", calls = 0; calls < 100; calls++) {
      const { body, next } = await list(`${query}&cursor=${cursor}`);
      found.push(...ids(body));
      if (!next) return found;
      cursor = next;
    }
    return ["(it never ends)"];
  };
  const first = await list();
  const plain = await prisma.post.findMany({
    where: { client: { workspaceId: ws.id } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 20,
    select: { id: true, status: true, approval: true, scheduledAt: true, title: true },
  });
  check("the body is a plain array of the same five fields", JSON.stringify(first.body) === JSON.stringify(plain), first.body[0]);
  check("page by page every post comes once, newest first, even those made in the same moment", same(await pages("limit=2"), ids(newestFirst)));
  check("so with a filter", same(await pages(`limit=2&status=PUBLISHED&clientId=${mill.id}`), ids(newestFirst.filter((p) => p.status === "PUBLISHED" && p.clientId === mill.id))));
  const [short, exact] = [await list("limit=71"), await list("limit=72")];
  check("a cursor comes only when there are more posts", short.next && !exact.next && exact.body.length === 72, [short.next, exact.next]);
  await prisma.post.delete({ where: { id: newestFirst[19].id } });
  await ws.addPosts(bakery.id, [{ body: "Just made", createdAt: hours(1) }]);
  check("the next page stays the same when the post before it is deleted and a new one is added",
    same(ids((await list(`cursor=${first.next}`)).body), ids(newestFirst.slice(20, 40))));
  const { next: foreign } = await list("limit=1", elsewhere.auth);
  const withForeign = ids((await list(`limit=100&cursor=${foreign}`)).body);
  const ours = ids(await prisma.post.findMany({ where: { client: { workspaceId: ws.id } } }));
  check("another workspace's cursor shows only this one's posts", foreign && same(withForeign.toSorted(), ours.toSorted()), withForeign.length);
  const encode = (text: string) => Buffer.from(text).toString("base64url");
  const bad = ["x", "undefined", newestFirst[0].id, encode("|"), encode(`${START}`), encode(`${START}|`), encode(`x|${newestFirst[0].id}`),
    encode(`99999999999999999|${newestFirst[0].id}`), encode(`${START}|a\0b`), encode(`${START}|a|b`)];
  const answers = await Promise.all(bad.map((cursor) => list(`cursor=${cursor}`)));
  check("a cursor that can't be read is a 400 that says so", answers.every((a) => a.status === 400 && /^cursor /.test(a.body.error) && a.body.details[0].path === "cursor"), answers);
  check("an empty one is the first page", same(ids((await list("cursor=")).body), ids((await list()).body)));

  console.log(`\n${passed} passed, ${failed} failed`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
