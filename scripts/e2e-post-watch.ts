/*
 * How a screen follows a post that is going out (src/lib/post-watch.ts): when it
 * asks, when it stops, and what it says to whoever pressed "Post now". With a
 * stand-in for the browser and the clock; touches no database and no network.
 *   npx tsx scripts/e2e-post-watch.ts
 */
import { getEventListeners } from "events";
import { mock } from "node:test";
import { toast } from "sonner";
import { STATUS_IDS_MAX } from "@/lib/post-filters";
import { asFound, tellHowItWent, watchPost, type PostNow, type StatusAnswer } from "@/lib/post-watch";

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

// ------------------------------------------------------------ the browser
const page = Object.assign(new EventTarget(), { hidden: false });
const connection = { onLine: true };
for (const [name, value] of Object.entries({ document: page, window: new EventTarget(), navigator: connection })) {
  Object.defineProperty(globalThis, name, { value, configurable: true });
}
const listening = () => getEventListeners(page, "visibilitychange").length + getEventListeners(window, "online").length;

// ------------------------------------------------------------ Cue
const post = (id: string, status: PostNow["status"], error: string | null = null, approval: PostNow["approval"] = "APPROVED"): PostNow =>
  ({ id, status, approval, targets: [{ id: `${id}-1`, status: status === "PUBLISHED" ? "PUBLISHED" : "FAILED", error, permalink: null }] });
let asked: { at: number; ids: string[]; limited: boolean }[] = [];
let answer: (ids: string[]) => Response | Promise<Response>;
const from = (workspaceId: string, posts: PostNow[]) => Response.json({ workspaceId, posts } satisfies StatusAnswer);
const stands = (...posts: PostNow[]) => (answer = (ids) => from("northwind", posts.filter((p) => ids.includes(p.id))));
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const ids = url.split("?ids=")[1].split(",");
  asked.push({ at: Date.now(), ids, limited: init?.signal instanceof AbortSignal });
  return answer(ids);
}) as typeof fetch;

/** Lets the time go by, and everything happen that was due in it. */
async function pass(seconds: number) {
  for (let i = 0; i < seconds * 2; i++) {
    mock.timers.tick(500);
    for (let turn = 0; turn < 3; turn++) await new Promise((done) => setImmediate(done));
  }
}
const start = () => {
  asked = [];
  return Date.now();
};

async function main() {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 27) });
  const heard: (string | null)[] = [];
  const hear = (found: PostNow | null) => void heard.push(found && `${found.id} ${found.status}`);

  console.log("when it asks");
  stands(post("a", "PUBLISHING"));
  let began = start();
  let stop = watchPost("a", hear);
  await pass(240);
  const gaps = asked.map((a, i) => a.at - (i ? asked[i - 1].at : began));
  check("for the first time after 3 seconds", gaps[0] === 3_000, gaps);
  check("then less and less often, but every 30 seconds at least", gaps.every((g, i) => !i || g >= gaps[i - 1]) && gaps.at(-1)! >= 30_000 && gaps.at(-1)! <= 30_500, gaps);
  check("each time with a limit to how long it waits", asked.every((a) => a.limited));
  began = start();
  const stopOther = watchPost("b", hear);
  await pass(4);
  check("someone presses Post now again: soon, and for both in one question", asked.length === 1 && asked[0].at - began === 3_000 && asked[0].ids.join() === "a,b", asked);
  stopOther();
  stop();
  began = start();
  stop = watchPost("a", hear, 0);
  await pass(8);
  check("at once for a list that was just loaded, and then as always", asked.map((a) => a.at - began).join() === "500,3500,8000", asked.map((a) => a.at - began));
  stop();
  start();
  await pass(120);
  check("the page is left: not any more", !asked.length && !listening(), [asked, listening()]);

  const many = Array.from({ length: STATUS_IDS_MAX + 10 }, (_, i) => watchPost(`p${i}`, hear));
  await pass(4);
  check(`never for more than ${STATUS_IDS_MAX} posts at once`, asked.length === 1 && asked[0].ids.length === STATUS_IDS_MAX, asked);
  for (const end of many) end();

  console.log("\nwhen it stops");
  heard.length = 0;
  stands(post("a", "PUBLISHED"));
  watchPost("a", hear);
  start();
  await pass(120);
  check("once the post is out, and it says so once", asked.length === 1 && heard.join() === "a PUBLISHED" && !listening(), [asked, heard]);
  stands();
  watchPost("a", hear);
  await pass(120);
  check("once the post is gone", heard.join() === "a PUBLISHED," && heard[1] === null && !listening(), heard);
  heard.length = 0;
  answer = () => Response.json({ error: "Sign in to continue." }, { status: 401 });
  watchPost("a", hear);
  watchPost("b", hear);
  start();
  await pass(120);
  check("once they are signed out, for every post", asked.length === 1 && !heard.length && !listening(), [asked, heard]);
  stands(post("a", "PUBLISHING"));
  watchPost("a", hear);
  began = start();
  await pass(60 * 60);
  const last = asked.at(-1)!.at - began;
  check("after 45 minutes, whatever happens", last > 44 * 60_000 && last <= 45 * 60_000 && !listening(), last);
  heard.length = 0;
  let late: (res: Response) => void = () => {};
  answer = () => new Promise((resolve) => (late = resolve));
  stop = watchPost("a", hear);
  await pass(4);
  stop();
  late(from("northwind", [post("a", "PUBLISHED")]));
  await pass(4);
  check("an answer that comes after that isn't told", !heard.length && !listening(), heard);

  heard.length = 0;
  stands(post("a", "PUBLISHING"));
  watchPost("a", hear);
  await pass(4);
  answer = () => from("another", []);
  await pass(60);
  const elsewhere = heard.join();
  stands(post("a", "PUBLISHED"));
  await pass(35);
  check("not when another tab went to another workspace: it hears the end once that's back", elsewhere === "a PUBLISHING" && heard.join() === "a PUBLISHING,a PUBLISHED" && !listening(), [elsewhere, heard]);

  console.log("\nwhen nobody looks, or nothing answers");
  stands(post("a", "PUBLISHING"));
  stop = watchPost("a", hear);
  for (const [what, away, back] of [
    ["the tab is hidden", () => (page.hidden = true), () => { page.hidden = false; page.dispatchEvent(new Event("visibilitychange")); }],
    ["there is no connection", () => (connection.onLine = false), () => { connection.onLine = true; window.dispatchEvent(new Event("online")); }],
  ] as const) {
    away();
    start();
    await pass(300);
    const meanwhile = asked.length;
    back();
    await pass(1);
    check(`${what}: it asks nothing, and at once when that's over`, meanwhile === 0 && asked.length === 1, [meanwhile, asked]);
  }
  stop();
  for (const [what, says] of Object.entries({
    "Cue can't be reached": () => Promise.reject(new TypeError("fetch failed")),
    "Cue answers with an error": () => Response.json({ error: "Something went wrong." }, { status: 500 }),
    "only the server in front of Cue answers": () => new Response("Bad gateway", { status: 502 }),
    "something else answers, a sign-in page of a hotel for example": () => new Response("<html>", { status: 200 }),
  })) {
    heard.length = 0;
    answer = says;
    watchPost("a", hear);
    start();
    await pass(20);
    const tries = asked.length;
    const quiet = !heard.length;
    stands(post("a", "FAILED"));
    await pass(60);
    check(`${what}: it asks again later, and says nothing until it knows`, tries > 2 && quiet && heard.join() === "a FAILED", [tries, heard]);
  }

  console.log("\nwhat whoever pressed Post now is told");
  const messages = () => toast.getHistory().map((t) => ("title" in t ? `${t.type}: ${t.title} | ${t.description}` : ""));
  /** What someone hears about a post of their own, as it stands at each step. */
  const told = async (text: string, ...steps: PostNow[][]) => {
    const before = messages().length;
    const id = `told-${before}`;
    tellHowItWent(id, text);
    for (const posts of steps) {
      stands(...posts.map((p) => ({ ...p, id })));
      await pass(35);
    }
    return messages().slice(before);
  };
  const out = await told("Our new roastery\nis open", [post("a", "PUBLISHING")], [post("a", "PUBLISHED")]);
  check("it's out: that, once, with the first line of the post", out.join() === "success: Published | Our new roastery", out);
  const refused = await told("Hello", [post("a", "FAILED", "LinkedIn said no.")]);
  check("it failed: that, and why", refused.join() === "error: Couldn't publish | Hello\nLinkedIn said no.", refused);
  const partial = post("a", "PARTIAL", "LinkedIn said no.");
  partial.targets.unshift({ id: "a-0", status: "PUBLISHED", error: null, permalink: null });
  const partly = await told("Hello", [partial]);
  check("only some accounts have it: that, and why", partly.join() === "error: Didn't go out everywhere | Hello\nLinkedIn said no.", partly);
  const later = await told("Hello", [post("a", "PUBLISHING", "LinkedIn is busy.")], [post("a", "PUBLISHING", "LinkedIn is busy.")], [post("a", "PUBLISHED")]);
  check("it is tried again: a warning, once, and then how that went", later.join("; ") === "warning: Something went wrong. Cue tries again in a few minutes. | Hello\nLinkedIn is busy.; success: Published | Hello", later);
  const back = await told("Hello", [post("a", "PUBLISHING", "LinkedIn is busy.")], [post("a", "SCHEDULED", null, "PENDING")]);
  check("it has to be approved again: that, in place of the warning", back.join("; ") === "warning: It changed after it was approved. It goes out once it's approved again. | Hello", back);
  const moved = await told("Hello", [post("a", "SCHEDULED")]);
  const deleted = await told("Hello", []);
  check("someone planned it for later, or deleted it: nothing", !moved.length && !deleted.length, [moved, deleted]);
  const [long] = await told(`${"word ".repeat(30)}`, [post("a", "PUBLISHED")]);
  check("a long text is cut", long === `success: Published | ${"word ".repeat(12).trimEnd()}…`, long);
  const [emoji] = await told(`${"a".repeat(59)}🚀 and more`, [post("a", "PUBLISHED")]);
  check("...but no emoji in half", emoji === `success: Published | ${"a".repeat(59)}🚀…`, emoji);

  console.log("\nwhat a list shows");
  const card = { ...post("a", "PUBLISHING", "LinkedIn said no."), clientName: "Northwind" };
  card.targets.push({ id: "a-2", status: "PROCESSING", error: null, permalink: null });
  const shown = asFound(card, { ...post("a", "PUBLISHED"), targets: [{ id: "a-2", status: "PUBLISHED", error: null, permalink: "https://linkedin.test/1" }] });
  check("the newest status, without an account that was disconnected", shown.clientName === "Northwind" && shown.status === "PUBLISHED" && shown.targets.map((t) => `${t.id} ${t.status} ${t.permalink}`).join() === "a-2 PUBLISHED https://linkedin.test/1", shown);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.log("  FAIL", e);
  process.exit(1);
});
