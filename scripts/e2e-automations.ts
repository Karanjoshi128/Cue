/*
 * End-to-end test of Instagram automations against a THROWAWAY local Postgres,
 * with Instagram's API faked. Never point it at a real database: it deletes
 * every workspace first, and refuses to run unless DATABASE_URL is local and
 * the database name contains "test".
 *
 *   1. createdb cue_test on a local Postgres, then push the schema to it
 *      (prisma db push --schema <copy with the local URL written in>).
 *   2. DATABASE_URL=postgresql://postgres@localhost:55432/cue_test \
 *      TOKEN_ENC_KEY=<64 hex chars> META_APP_SECRET=test-secret \
 *      NEXT_PUBLIC_IG_AUTOMATIONS=1 npx tsx scripts/e2e-automations.ts
 */
import "next/dist/server/node-environment-baseline"; // before any other part of Next
import crypto from "crypto";
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";
import { workUnitAsyncStorage } from "next/dist/server/app-render/work-unit-async-storage.external";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { unwrap } from "@/lib/action-result";
import { checkCommentsNow, saveAutomation, setAutomationEnabled, type AutomationInput } from "@/lib/automation-actions";
import { getAutomationsPage } from "@/lib/automations/data";
import { prisma } from "@/lib/prisma";
import { encrypt } from "@/lib/crypto";
import { matchesKeywords, cleanKeywords, findEmail, findPhone } from "@/lib/automations/match";
import { hasAutomationScopes, instagramScopes } from "@/lib/automations/config";
import { verifySignature, commentsFromWebhook, messagesFromWebhook } from "@/lib/automations/webhook";
import {
  ingestComments,
  processRun,
  pollAccount,
  handleWebhookComments,
  automationBlocker,
} from "@/lib/automations/engine";
import { handleIncomingMessages, sendFollowUps, type IncomingMessage } from "@/lib/automations/conversation";
import { runAutomations } from "@/lib/automations/cron";
import { accountSelect, fill, tapPayload } from "@/lib/automations/shared";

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

// ------------------------------------------------------------ Instagram fake
const IG = "17841400000000001";
type Call = { method: string; url: string; path: string; body: Record<string, unknown> | undefined };
const calls: Call[] = [];
let media: { id: string; timestamp: string; caption?: string }[] = [];
const comments: Record<string, unknown[]> = {};
type FakeError = { code: number; message: string; error_subcode?: number; is_transient?: boolean };
const missingMedia = new Set<string>();
const commentErrors = new Map<string, FakeError>();
const postErrors = new Map<string, FakeError>();
let mediaListError: FakeError | null = null;
const unknownObject = (id: string): FakeError => ({
  message: `Unsupported get request. Object with ID '${id}' does not exist, cannot be loaded due to missing permissions, or does not support this operation`,
  code: 100,
  error_subcode: 33,
});
const commentAuthor = new Map<string, string>(); // comment id -> commenter igsid
const followers = new Set<string>();
const rateLimitOnce = new Set<string>();
let templateRejected = false;
let mid = 0;

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  if (!url.startsWith("https://graph.instagram.com/")) throw new Error(`unexpected fetch ${url}`);
  const u = new URL(url);
  const path = u.pathname.replace(/^\/v[\d.]+/, "");
  calls.push({ method, url, path, body });

  if (method === "GET" && path === "/me/media") {
    return mediaListError ? json(400, { error: mediaListError }) : json(200, { data: media });
  }
  const cm = /^\/([^/]+)\/comments$/.exec(path);
  if (method === "GET" && cm) {
    const id = cm[1];
    const error = commentErrors.get(id) ?? (missingMedia.has(id) ? unknownObject(id) : null);
    if (error) return json(400, { error });
    return json(200, { data: comments[id] ?? [] });
  }
  if (method === "GET" && /^\/m_[^/]+$/.test(path)) {
    const id = path.slice(1);
    const error = postErrors.get(id) ?? (missingMedia.has(id) ? unknownObject(id) : null);
    return error ? json(400, { error }) : json(200, { id });
  }
  const rp = /^\/([^/]+)\/replies$/.exec(path);
  if (method === "POST" && rp) return json(200, { id: `reply_${rp[1]}` });
  if (method === "POST" && path === `/${IG}/messages`) {
    const r = body.recipient as { comment_id?: string; id?: string };
    const key = r.comment_id ?? r.id ?? "";
    if (key.includes("nontester")) {
      return json(400, { error: { message: "(#100) Thread does not exist", code: 100, error_subcode: 2534001 } });
    }
    if (rateLimitOnce.has(key)) {
      rateLimitOnce.delete(key);
      return json(400, { error: { message: "(#4) Application request limit reached", code: 4, is_transient: true } });
    }
    if (templateRejected && (body.message as { attachment?: unknown }).attachment) {
      return json(400, { error: { message: "(#100) Invalid parameter", code: 100 } });
    }
    const recipientId = r.comment_id ? (commentAuthor.get(r.comment_id) ?? "igsid_unknown") : r.id;
    return json(200, { recipient_id: recipientId, message_id: `mid_${++mid}` });
  }
  if (method === "GET" && path.startsWith("/igsid_")) {
    const id = path.slice(1);
    return json(200, { username: id.replace("igsid_", ""), is_user_follow_business: followers.has(id) });
  }
  if (method === "POST" && path === "/me/subscribed_apps") return json(200, { success: true });
  throw new Error(`unhandled ${method} ${path}`);
}) as typeof fetch;

function comment(id: string, text: string, from: string, minutesAgo = 1, extra: object = {}) {
  commentAuthor.set(id, `igsid_${from}`);
  return {
    id,
    text,
    timestamp: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    from: { id: `igsid_${from}`, username: from },
    ...extra,
  };
}

/** The messages sent to one recipient (a comment id or an igsid), oldest first. */
function messagesTo(key: string) {
  return calls
    .filter((c) => c.method === "POST" && c.path === `/${IG}/messages`)
    .filter((c) => {
      const r = c.body!.recipient as { comment_id?: string; id?: string };
      return r.comment_id === key || r.id === key;
    })
    .map((c) => c.body!.message as {
      text?: string;
      attachment?: { payload: { text: string; buttons: { type: string; payload?: string; url?: string; title: string }[] } };
    });
}
const textOf = (m: ReturnType<typeof messagesTo>[number] | undefined) => m?.text ?? m?.attachment?.payload.text ?? "";
const buttonOf = (m: ReturnType<typeof messagesTo>[number] | undefined) => m?.attachment?.payload.buttons[0];

function dm(senderId: string, text: string, extra: Partial<IncomingMessage> = {}): IncomingMessage {
  return { igUserId: IG, senderId, mid: `m_${crypto.randomUUID()}`, text, payload: null, storyId: null, isEcho: false, at: new Date(), ...extra };
}
const tap = (senderId: string, runId: string) => dm(senderId, "Send me the link", { payload: tapPayload(runId) });

async function accountRow(id: string) {
  return prisma.socialAccount.findUniqueOrThrow({ where: { id }, select: accountSelect });
}
const runOf = (commentId: string) => prisma.automationRun.findUniqueOrThrow({ where: { commentId } });

/** Runs `work` as Next runs an action of the person with this address. */
function as<T>(email: string, work: () => Promise<T>): Promise<T> {
  const { headers, cookies } = new NextRequest("http://localhost/", { headers: { cookie: `cue_dev_user=${encodeURIComponent(email)}` } });
  return workAsyncStorage.run({ route: "/", incrementalCache: {} } as never, () =>
    workUnitAsyncStorage.run({ type: "request", phase: "action", headers, cookies, userspaceMutableCookies: cookies } as never, work),
  );
}

async function main() {
  const url = process.env.DATABASE_URL ?? "";
  const [{ db }] = await prisma.$queryRaw<{ db: string }[]>`select current_database() as db`;
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(url) || !db.includes("test")) {
    throw new Error(`Refusing to run against ${db}: needs a local database with "test" in its name.`);
  }

  for (const t of [
    "automationRun", "automationRule", "lead", "inboxComment", "bioClick", "bioPage", "alertLog",
    "postTarget", "post", "socialAccount", "client", "user", "workspace",
  ] as const) {
    // @ts-expect-error every model here has deleteMany
    await prisma[t].deleteMany();
  }

  console.log("\nmatcher");
  check("WORD matches LINK in sentence", matchesKeywords("LINK please 🙏", ["link"], "WORD"));
  check("WORD ignores 'linked'", !matchesKeywords("I linked it", ["link"], "WORD"));
  check("WORD matches phrase", matchesKeywords("can you send link?", ["send link"], "WORD"));
  check("WORD matches full-width", matchesKeywords("ＬＩＮＫ", ["link"], "WORD"));
  check("WORD matches Hindi", matchesKeywords("मुझे गाइड चाहिए", ["गाइड"], "WORD"));
  check("WORD matches emoji keyword", matchesKeywords("🔥🔥", ["🔥"], "WORD"));
  check("CONTAINS matches 'linked'", matchesKeywords("I linked it", ["link"], "CONTAINS"));
  check("ANY_COMMENT matches", matchesKeywords("hi", [], "ANY_COMMENT"));
  check("keyword with regex chars", matchesKeywords("price? $49", ["$49"], "WORD"));
  check("cleanKeywords dedupes + lowercases", JSON.stringify(cleanKeywords([" LINK", "link", "", "Guide "])) === '["link","guide"]');
  check("fuzzy: swapped letters (lnik)", matchesKeywords("lnik pls", ["link"], "WORD", true));
  check("fuzzy: doubled letter (linkk)", matchesKeywords("linkk", ["link"], "WORD", true));
  check("fuzzy: 4 letters don't take a different word (line)", !matchesKeywords("next line", ["link"], "WORD", true));
  check("fuzzy: 5+ letters take one slip (gude)", matchesKeywords("gude please", ["guide"], "WORD", true));
  check("fuzzy: not two slips (gde)", !matchesKeywords("gde", ["guide"], "WORD", true));
  check("fuzzy off: lnik doesn't match", !matchesKeywords("lnik", ["link"], "WORD", false));
  check("fuzzy: under 4 letters stays exact", !matchesKeywords("hii", ["hi"], "WORD", true));
  check("findEmail picks the address", findEmail("sure it's Maya@Example.com.") === "maya@example.com");
  check("findEmail rejects junk", findEmail("no thanks") === null);
  check("findPhone keeps + and digits", findPhone("call +91 98765-43210 pls") === "+919876543210");
  check("findPhone rejects short numbers", findPhone("room 12") === null);

  console.log("\nconfig");
  check("default connect = publishing only", instagramScopes().join() === "instagram_business_basic,instagram_business_content_publish");
  check("?comments=1 adds comments only", instagramScopes({ comments: true }).includes("instagram_business_manage_comments") && !instagramScopes({ comments: true }).includes("instagram_business_manage_messages"));
  check("?automations=1 adds comments + messages", hasAutomationScopes(instagramScopes({ automations: true }).join(",")));

  console.log("\nwebhook parsing + signature");
  const payload = {
    object: "instagram",
    entry: [{ id: IG, time: Math.floor(Date.now() / 1000), changes: [{ field: "comments", value: { id: "wh_1", text: "GUIDE pls", from: { id: "igsid_webhook.fan", username: "webhook.fan" }, media: { id: "m_any", media_product_type: "FEED" } } }, { field: "live_comments", value: { id: "x" } }] }],
  };
  commentAuthor.set("wh_1", "igsid_webhook.fan");
  const raw = JSON.stringify(payload);
  const sig = "sha256=" + crypto.createHmac("sha256", process.env.META_APP_SECRET!).update(raw).digest("hex");
  check("valid signature accepted", verifySignature(raw, sig));
  check("tampered body rejected", !verifySignature(raw + " ", sig));
  check("missing header rejected", !verifySignature(raw, null));
  const parsed = commentsFromWebhook(payload);
  check("parses one comment for the account", parsed.get(IG)?.length === 1 && parsed.get(IG)![0].mediaId === "m_any");
  const msgPayload = {
    object: "instagram",
    entry: [{
      id: IG, time: Date.now(),
      messaging: [
        { sender: { id: "igsid_a" }, recipient: { id: IG }, timestamp: Date.now(), postback: { mid: "pb1", title: "Send me the link", payload: "cue:tap:run1" } },
        { sender: { id: "igsid_b" }, recipient: { id: IG }, timestamp: Date.now(), message: { mid: "mm1", text: "love it", reply_to: { story: { id: "story9", url: "x" } } } },
        { sender: { id: IG }, recipient: { id: "igsid_b" }, timestamp: Date.now(), message: { mid: "mm2", text: "thanks!", is_echo: true } },
      ],
    }],
  };
  const msgs = messagesFromWebhook(msgPayload);
  check("parses a postback", msgs[0]?.payload === "cue:tap:run1" && msgs[0].senderId === "igsid_a");
  check("parses a story reply", msgs[1]?.storyId === "story9" && msgs[1].text === "love it");
  check("flags echoes", msgs[2]?.isEcho === true);

  // A workspace with one Instagram account that has comment + message access.
  const ws = await prisma.workspace.create({ data: { name: "Test WS" } });
  const user = await prisma.user.create({
    data: { email: "t@example.com", workspaceId: ws.id, role: "ADMIN", memberships: { create: { workspaceId: ws.id, role: "ADMIN" } } },
  });
  const client = await prisma.client.create({ data: { name: "Local Test Client", workspaceId: ws.id } });
  const account = await prisma.socialAccount.create({
    data: {
      clientId: client.id, platform: "INSTAGRAM", externalId: IG, displayName: "@cue.test",
      accessToken: encrypt("token-abc"), refreshToken: encrypt("token-abc"),
      tokenExpires: new Date(Date.now() + 50 * 24 * 3600_000),
      scopes: instagramScopes({ automations: true }).join(","),
    },
  });
  const hourAgo = new Date(Date.now() - 3600_000);
  const base = { clientId: client.id, accountId: account.id, activeSince: hourAgo };
  const anyRule = await prisma.automationRule.create({
    data: {
      ...base, name: "Guide", scope: "ANY_POST", keywords: ["guide", "link"], matchMode: "WORD",
      replies: ["Sent {username}!"], dmText: "Hey {username}, here you go", dmButtonLabel: "Open", dmButtonUrl: "https://example.com/guide",
    },
  });

  console.log("\npoll: match, ignore, dedupe, once-per-person, leads");
  media = [{ id: "m_any", timestamp: new Date().toISOString() }];
  comments.m_any = [
    comment("c_match", "GUIDE please!", "maya"),
    comment("c_nomatch", "nice photo", "raj"),
    comment("c_own", "guide", "cue.test"),
    comment("c_reply", "guide", "maya", 1, { parent_id: "c_match" }),
    comment("c_old", "guide", "old.fan", 8 * 24 * 60),
    comment("c_before_active", "guide", "early.bird", 120),
    comment("c_again", "link?", "maya"),
    comment("c_nontester", "LINK", "nontester"),
    comment("c_typo", "lnik pls", "typo.fan"),
  ];
  const r1 = await pollAccount(account.id);
  const byId = Object.fromEntries((await prisma.automationRun.findMany()).map((r) => [r.commentId, r]));
  check("poll returned no error", !r1.error, r1.error);
  check("matching comment SENT", byId.c_match?.status === "SENT", byId.c_match);
  check("delivered in one step (no gate)", byId.c_match?.stage === "DONE" && byId.c_match?.deliveredAt);
  check("recipientId kept from the private reply", byId.c_match?.recipientId === "igsid_maya");
  check("non-matching ignored", !byId.c_nomatch);
  check("own comment ignored", !byId.c_own);
  check("reply comment ignored", !byId.c_reply);
  check("8-day-old comment ignored", !byId.c_old);
  check("comment before activeSince ignored", !byId.c_before_active);
  check("same person again SKIPPED", byId.c_again?.status === "SKIPPED", byId.c_again);
  check("non-tester DM FAILED with tester hint", byId.c_nontester?.status === "FAILED" && /Instagram Testers/.test(byId.c_nontester?.dmError ?? ""));
  check("no public reply when DM failed", byId.c_nontester?.replyId === null && /DM didn't go/.test(byId.c_nontester?.replyError ?? ""));
  check("typo 'lnik' triggers (fuzzy on by default)", byId.c_typo?.status === "SENT");
  const first = messagesTo("c_match")[0];
  check("DM sent as a link button", buttonOf(first)?.type === "web_url" && buttonOf(first)?.url === "https://example.com/guide");
  check("{username} filled in DM", textOf(first) === "Hey @maya, here you go");
  check("bearer token, not query param", !calls.some((c) => c.url.includes("access_token")));
  const leadMaya = await prisma.lead.findUnique({ where: { accountId_igsid: { accountId: account.id, igsid: "igsid_maya" } } });
  check("lead recorded with 2 touches", leadMaya?.username === "maya" && leadMaya.touches === 2 && leadMaya.source === "COMMENT", leadMaya);
  const ruleAfter = await prisma.automationRule.findUniqueOrThrow({ where: { id: anyRule.id } });
  check("counters: matched 4, dm 2, delivered 2, reply 2", ruleAfter.matchedCount === 4 && ruleAfter.dmSentCount === 2 && ruleAfter.deliveredCount === 2 && ruleAfter.replyCount === 2, ruleAfter);
  const before = await prisma.automationRun.count();
  await pollAccount(account.id);
  check("re-polling creates no duplicates", (await prisma.automationRun.count()) === before);

  console.log("\nhold words");
  await prisma.automationRule.update({ where: { id: anyRule.id }, data: { holdWords: ["scam"] } });
  comments.m_any.push(comment("c_scam", "is this guide a SCAM?", "angry.user"));
  const sentBefore = calls.length;
  await pollAccount(account.id);
  const held = await runOf("c_scam");
  check("held, nothing sent", held.status === "HELD" && /scam/.test(held.heldReason ?? "") && calls.filter((c) => c.method === "POST").length === calls.slice(0, sentBefore).filter((c) => c.method === "POST").length);
  check("heldCount counted", (await prisma.automationRule.findUniqueOrThrow({ where: { id: anyRule.id } })).heldCount === 1);
  await prisma.automationRule.update({ where: { id: anyRule.id }, data: { holdWords: [] } });

  console.log("\nrate limit retry, template fallback");
  comments.m_any.push(comment("c_throttled", "link", "busy.user"));
  rateLimitOnce.add("c_throttled");
  await pollAccount(account.id);
  let throttled = await runOf("c_throttled");
  check("throttled run stays QUEUED", throttled.status === "QUEUED" && /limit/.test(throttled.lastError ?? ""));
  check("not due yet → processRun returns null", (await processRun(throttled.id)) === null);
  await prisma.automationRun.update({ where: { id: throttled.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
  check("retry sends", (await processRun(throttled.id)) === "SENT");
  throttled = await runOf("c_throttled");
  check("lastError cleared, 2 attempts", throttled.lastError === null && throttled.attempts === 2);
  templateRejected = true;
  comments.m_any.push(comment("c_plain", "guide", "plain.user"));
  await pollAccount(account.id);
  check("refused template falls back to text with the link", (await runOf("c_plain")).status === "SENT" && textOf(messagesTo("c_plain").at(-1)).includes("https://example.com/guide"));
  templateRejected = false;

  console.log("\nDM variants rotate");
  const variants = await prisma.automationRule.create({
    data: { ...base, name: "Variants", scope: "ONE_POST", mediaId: "m_var", keywords: ["promo"], dmText: "A", dmVariants: ["B"], rotateEvery: 1 },
  });
  media = [{ id: "m_var", timestamp: new Date().toISOString() }, ...media];
  comments.m_var = [comment("c_v1", "promo", "v.one", 3), comment("c_v2", "promo", "v.two", 2), comment("c_v3", "promo", "v.three", 1)];
  await pollAccount(account.id);
  check("texts rotate A, B, A", ["c_v1", "c_v2", "c_v3"].map((id) => textOf(messagesTo(id)[0])).join("") === "ABA");
  await prisma.automationRule.update({ where: { id: variants.id }, data: { enabled: false } });

  console.log("\npacing");
  const filler = Array.from({ length: 200 }, (_, i) => ({
    ruleId: anyRule.id, commentId: `filler_${i}`, mediaId: "m_any", commenterId: `x${i}`, commentText: "x",
    commentedAt: new Date(), source: "POLL" as const, status: "SENT" as const, dmSentAt: new Date(), stage: "DONE" as const,
  }));
  await prisma.automationRun.createMany({ data: filler });
  comments.m_any.push(comment("c_paced", "guide", "paced.user"));
  await pollAccount(account.id);
  let paced = await runOf("c_paced");
  check("at the hourly cap the run waits", paced.status === "QUEUED" && /Pacing/.test(paced.lastError ?? "") && paced.attempts === 0, paced);
  await prisma.automationRun.deleteMany({ where: { commentId: { startsWith: "filler_" } } });
  await prisma.automationRun.update({ where: { id: paced.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
  await processRun(paced.id);
  paced = await runOf("c_paced");
  check("goes out once under the cap", paced.status === "SENT");

  console.log("\nfollow gate");
  await prisma.automationRule.update({ where: { id: anyRule.id }, data: { enabled: false } });
  const gate = await prisma.automationRule.create({
    data: {
      ...base, name: "Gate", scope: "ONE_POST", mediaId: "m_gate", keywords: ["free"], replies: ["Check your DMs"],
      dmText: "Here's the freebie", dmButtonLabel: "Get it", dmButtonUrl: "https://example.com/free", followGate: true,
      followUpText: "Still want it? Tap below once you follow.", followUpMinutes: 1,
    },
  });
  media = [{ id: "m_gate", timestamp: new Date().toISOString() }];
  comments.m_gate = [comment("c_gate", "FREE pls", "gate.fan")];
  await pollAccount(account.id);
  let g = await runOf("c_gate");
  const gateMsg = messagesTo("c_gate")[0];
  check("first DM is the tap button", buttonOf(gateMsg)?.type === "postback" && buttonOf(gateMsg)?.payload === tapPayload(g.id));
  check("run waits for the tap", g.status === "SENT" && g.stage === "WAIT_TAP" && g.recipientId === "igsid_gate.fan" && !g.deliveredAt);
  check("no follow-up before they interact (window closed)", g.followUpAt === null);
  await handleIncomingMessages([tap("igsid_gate.fan", g.id)]);
  g = await runOf("c_gate");
  const notFollowing = messagesTo("igsid_gate.fan").at(-1);
  check("non-follower is asked to follow, with the button again", /Follow @cue.test first/.test(textOf(notFollowing)) && buttonOf(notFollowing)?.type === "postback");
  check("stage WAIT_FOLLOW, follow-up scheduled", g.stage === "WAIT_FOLLOW" && g.followUpAt !== null && g.lastUserAt !== null);
  await prisma.automationRun.update({ where: { id: g.id }, data: { followUpAt: new Date(Date.now() - 1000) } });
  check("follow-up sends once", (await sendFollowUps()) === 1 && (await sendFollowUps()) === 0);
  check("follow-up text went out", /Still want it/.test(textOf(messagesTo("igsid_gate.fan").at(-1))));
  followers.add("igsid_gate.fan");
  await handleIncomingMessages([tap("igsid_gate.fan", g.id)]);
  g = await runOf("c_gate");
  const delivered = messagesTo("igsid_gate.fan").at(-1);
  check("follower gets the link", textOf(delivered) === "Here's the freebie" && buttonOf(delivered)?.url === "https://example.com/free");
  check("run DONE and delivered", g.stage === "DONE" && g.deliveredAt !== null);
  check("deliveredCount counted once", (await prisma.automationRule.findUniqueOrThrow({ where: { id: gate.id } })).deliveredCount === 1);
  const wrongPerson = messagesTo("igsid_intruder").length;
  await handleIncomingMessages([tap("igsid_intruder", g.id)]);
  check("someone else's tap is ignored", messagesTo("igsid_intruder").length === wrongPerson);

  console.log("\nreplying YES counts as the tap");
  comments.m_gate.push(comment("c_gate2", "free", "yes.fan"));
  followers.add("igsid_yes.fan");
  await pollAccount(account.id);
  await handleIncomingMessages([dm("igsid_yes.fan", "YES")]);
  check("text reply delivers to a follower", (await runOf("c_gate2")).stage === "DONE");

  console.log("\nfollow gate + email capture");
  await prisma.automationRule.update({ where: { id: gate.id }, data: { enabled: false } });
  const capture = await prisma.automationRule.create({
    data: {
      ...base, name: "Capture", scope: "ONE_POST", mediaId: "m_cap", keywords: ["ebook"], dmText: "Your ebook",
      dmButtonLabel: "Download", dmButtonUrl: "https://example.com/ebook", followGate: true, collect: "EMAIL",
    },
  });
  media = [{ id: "m_cap", timestamp: new Date().toISOString() }];
  comments.m_cap = [comment("c_cap", "ebook", "reader")];
  followers.add("igsid_reader");
  await pollAccount(account.id);
  let c = await runOf("c_cap");
  await handleIncomingMessages([tap("igsid_reader", c.id)]);
  c = await runOf("c_cap");
  check("follower is asked for an email", c.stage === "WAIT_ANSWER" && /email/.test(textOf(messagesTo("igsid_reader").at(-1))));
  await handleIncomingMessages([dm("igsid_reader", "nope")]);
  check("a non-email gets asked again", (await runOf("c_cap")).stage === "WAIT_ANSWER" && /doesn't look like an email/.test(textOf(messagesTo("igsid_reader").at(-1))));
  await handleIncomingMessages([dm("igsid_reader", "it's Reader@Mail.com.")]);
  c = await runOf("c_cap");
  const lead = await prisma.lead.findUnique({ where: { accountId_igsid: { accountId: account.id, igsid: "igsid_reader" } } });
  check("email saved on the lead", lead?.email === "reader@mail.com", lead);
  check("then the link, run DONE", c.stage === "DONE" && buttonOf(messagesTo("igsid_reader").at(-1))?.url === "https://example.com/ebook");
  check("leadCount counted", (await prisma.automationRule.findUniqueOrThrow({ where: { id: capture.id } })).leadCount === 1);

  console.log("\nstory reply trigger");
  const story = await prisma.automationRule.create({
    data: { ...base, name: "Story", trigger: "STORY_REPLY", matchMode: "ANY_COMMENT", dmText: "Thanks for the reply! Here's the link", dmButtonLabel: "Open", dmButtonUrl: "https://example.com/story" },
  });
  const repliesBefore = calls.filter((x) => x.path.endsWith("/replies")).length;
  await handleIncomingMessages([dm("igsid_story.fan", "🔥", { storyId: "story1" })]);
  const sRun = await prisma.automationRun.findFirst({ where: { ruleId: story.id } });
  check("story reply starts a run", sRun?.trigger === "STORY_REPLY" && sRun.status === "SENT" && sRun.mediaId === "story1");
  check("answered by DM to the person, no public reply", buttonOf(messagesTo("igsid_story.fan").at(-1))?.url === "https://example.com/story" && calls.filter((x) => x.path.endsWith("/replies")).length === repliesBefore);
  check("lead source STORY_REPLY", (await prisma.lead.findUnique({ where: { accountId_igsid: { accountId: account.id, igsid: "igsid_story.fan" } } }))?.source === "STORY_REPLY");

  console.log("\nDM keyword trigger");
  const dmRule = await prisma.automationRule.create({
    data: { ...base, name: "Price", trigger: "DM_KEYWORD", keywords: ["price"], dmText: "Plans start at ₹999", collect: "PHONE" },
  });
  await handleIncomingMessages([dm("igsid_buyer", "hi")]);
  check("a DM without the keyword is ignored", !(await prisma.automationRun.findFirst({ where: { ruleId: dmRule.id } })));
  await handleIncomingMessages([dm("igsid_buyer", "what's the prize?")]);
  let d = await prisma.automationRun.findFirst({ where: { ruleId: dmRule.id } });
  check("typo 'prize' matches 'price' and asks for a phone", d?.stage === "WAIT_ANSWER" && /phone/.test(textOf(messagesTo("igsid_buyer").at(-1))));
  await handleIncomingMessages([dm("igsid_buyer", "+91 99999 88888")]);
  d = await prisma.automationRun.findFirst({ where: { ruleId: dmRule.id } });
  check("phone saved, then the answer", d?.stage === "DONE" && textOf(messagesTo("igsid_buyer").at(-1)) === "Plans start at ₹999");
  check("phone on the lead", (await prisma.lead.findUnique({ where: { accountId_igsid: { accountId: account.id, igsid: "igsid_buyer" } } }))?.phone === "+919999988888");
  const echoBefore = calls.length;
  await handleIncomingMessages([dm(IG, "price", { isEcho: true })]);
  check("echoes are ignored", calls.length === echoBefore);

  console.log("\nwebhook comments + blockers");
  await prisma.automationRule.update({ where: { id: anyRule.id }, data: { enabled: true, activeSince: hourAgo } });
  await handleWebhookComments(commentsFromWebhook(payload));
  check("webhook comment SENT with source WEBHOOK", (await runOf("wh_1")).source === "WEBHOOK");
  await handleWebhookComments(commentsFromWebhook(payload));
  check("re-delivered webhook ignored", (await prisma.automationRun.count({ where: { commentId: "wh_1" } })) === 1);
  await prisma.socialAccount.update({ where: { id: account.id }, data: { scopes: instagramScopes({ comments: true }).join(",") } });
  check("blocker without message access", /Reconnect/.test(automationBlocker(await accountRow(account.id)) ?? ""));
  await prisma.socialAccount.update({ where: { id: account.id }, data: { scopes: instagramScopes({ automations: true }).join(",") } });

  console.log("\ncron");
  const old = await prisma.automationRun.create({
    data: { ruleId: anyRule.id, commentId: "c_ancient", mediaId: "m_any", commenterId: "x", commentText: "guide", commentedAt: new Date(Date.now() - 40 * 86400_000), source: "POLL", status: "SENT", createdAt: new Date(Date.now() - 31 * 86400_000) },
  });
  media = [{ id: "m_any", timestamp: new Date().toISOString() }];
  comments.m_any.push(comment("c_cron", "link", "cron.user", 0));
  const summary = await runAutomations();
  check("cron polled and sent", "polled" in summary && summary.polled === 1 && (await runOf("c_cron")).status === "SENT", summary);
  check("cron purged a 31-day-old run", !(await prisma.automationRun.findUnique({ where: { id: old.id } })));
  check("leads survive the purge", (await prisma.lead.count()) > 0);

  console.log("\nmissing Instagram posts");
  const watched = await prisma.automationRule.create({
    data: { ...base, name: "Missing post", scope: "ONE_POST", mediaId: "m_missing", keywords: ["restore"], dmText: "Welcome back" },
  });
  const live = await prisma.automationRule.create({
    data: { ...base, name: "Live post", scope: "ONE_POST", mediaId: "m_live", keywords: ["hello"], dmText: "Hi" },
  });
  const watchedRule = () => prisma.automationRule.findUniqueOrThrow({ where: { id: watched.id } });
  missingMedia.add("m_missing");
  comments.m_live = [comment("c_live", "hello", "live.fan")];
  const gone = await runAutomations();
  check("a missing watched post isn't a cron error", gone.errors === 0 && gone.missingPosts === 1 && gone.problems.length === 0, gone);
  const firstMissing = await watchedRule();
  check("rule stays on and records when the post went missing", firstMissing.enabled &&
    Math.abs(Date.now() - Number(firstMissing.mediaMissingSince)) < 60_000, firstMissing.mediaMissingSince);
  check("the other rule still answers", (await runOf("c_live")).status === "SENT");

  const again = await runAutomations();
  const stillMissing = await watchedRule();
  check("still counted without rewriting the rule", again.missingPosts === 1 &&
    stillMissing.mediaMissingSince?.getTime() === firstMissing.mediaMissingSince?.getTime() &&
    stillMissing.updatedAt.getTime() === firstMissing.updatedAt.getTime());

  const polled = await pollAccount(account.id);
  check("a check names the missing post, with comments on another one",
    polled.missing.length === 1 && polled.missing[0].mediaId === "m_missing" &&
    polled.missing[0].rules.map((r) => r.id).join() === watched.id && polled.comments > 0 && !polled.error, polled);

  missingMedia.delete("m_missing");
  comments.m_missing = [comment("c_restored", "restore", "returning.fan")];
  await runAutomations();
  check("restored post clears the date and answers", (await watchedRule()).mediaMissingSince === null &&
    (await runOf("c_restored")).status === "SENT");

  const expiredToken = { code: 190, message: "Invalid access token" };
  missingMedia.add("m_missing");
  // Somebody picks another post while the check is asking for this one.
  const instagram = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/m_missing?fields=id")) await prisma.automationRule.update({ where: { id: watched.id }, data: { mediaId: "m_live" } });
    return instagram(input, init);
  }) as typeof fetch;
  const overtaken = await pollAccount(account.id);
  globalThis.fetch = instagram;
  check("a post picked during the check isn't called missing", overtaken.missing.length === 1 &&
    (await watchedRule()).mediaId === "m_live" && (await watchedRule()).mediaMissingSince === null, overtaken);
  await prisma.automationRule.update({ where: { id: watched.id }, data: { mediaId: "m_missing" } });
  await runAutomations();
  const flagged = (await watchedRule()).mediaMissingSince;
  commentErrors.set("m_missing", expiredToken);
  const expired = await runAutomations();
  check("connection error names the account and reason", expired.errors === 1 && expired.missingPosts === 0 &&
    expired.problems.length === 1 && expired.problems[0].startsWith(`${account.displayName}: `) &&
    /reconnect/i.test(expired.problems[0]), expired);
  check("a connection error clears the date: the post may be there", flagged && (await watchedRule()).mediaMissingSince === null);
  commentErrors.delete("m_missing");
  await runAutomations();
  const flaggedAgain = (await watchedRule()).mediaMissingSince;
  mediaListError = expiredToken;
  const next = await prisma.automationRule.create({ data: { ...base, name: "Next post", scope: "ONE_POST", nextPost: true, keywords: ["next"], dmText: "Hi" } });
  const noAccess = await runAutomations();
  check("so does an account that can't be read at all", flaggedAgain && noAccess.errors === 1 &&
    noAccess.missingPosts === 0 && (await watchedRule()).mediaMissingSince === null, noAccess);
  mediaListError = null;
  await prisma.automationRule.delete({ where: { id: next.id } });

  await prisma.automationRule.update({ where: { id: watched.id }, data: { endsAt: new Date(Date.now() - 60_000), mediaMissingSince: hourAgo } });
  const over = await runAutomations();
  check("a campaign that's over isn't reported", over.errors === 0 && over.missingPosts === 0 &&
    (await watchedRule()).mediaMissingSince === null, over);
  await prisma.automationRule.update({ where: { id: watched.id }, data: { endsAt: null } });
  missingMedia.delete("m_missing");

  commentErrors.set("m_missing", unknownObject("m_missing"));
  postErrors.set("m_missing", expiredToken);
  const second = await runAutomations();
  check("if the post can't be looked up either, that reason is the one given", second.errors === 1 &&
    second.missingPosts === 0 && /reconnect/i.test(second.problems[0]), second);
  postErrors.delete("m_missing");
  const offLimits = await runAutomations();
  check("a post that's there but whose comments can't be read is an error", offLimits.errors === 1 &&
    offLimits.missingPosts === 0 && /missing permissions/.test(offLimits.problems[0]) &&
    (await watchedRule()).mediaMissingSince === null, offLimits);
  missingMedia.add("m_missing");
  commentErrors.set("m_missing", { ...unknownObject("m_missing"), is_transient: true });
  const passing = await runAutomations();
  check("a temporary fault is an error, not a missing post", passing.errors === 1 && passing.missingPosts === 0 &&
    (await watchedRule()).mediaMissingSince === null, passing);
  missingMedia.delete("m_missing");
  const invalid = { code: 100, message: "(#100) Invalid parameter" };
  commentErrors.set("m_missing", invalid);
  postErrors.set("m_missing", invalid);
  const refusal = await runAutomations();
  check("so is any other refusal", refusal.errors === 1 && refusal.missingPosts === 0 &&
    (await watchedRule()).mediaMissingSince === null, refusal);
  postErrors.delete("m_missing");
  commentErrors.delete("m_missing");

  media.unshift({ id: "m_vanished", timestamp: new Date().toISOString() });
  missingMedia.add("m_vanished");
  comments.m_any.push(comment("c_after_vanish", "link", "another.fan"));
  const vanished = await runAutomations();
  check("vanished any-post result is ignored", vanished.errors === 0 && vanished.missingPosts === 0 &&
    (await runOf("c_after_vanish")).status === "SENT", vanished);
  missingMedia.delete("m_vanished");
  commentErrors.set("m_vanished", unknownObject("m_vanished"));
  const blocked = await runAutomations();
  check("an any-post rule reports comments it can't read", blocked.errors === 1 && blocked.missingPosts === 0, blocked);
  commentErrors.delete("m_vanished");

  // A rule waiting for a scheduled Cue post learns its Instagram id once it's live.
  const cuePost = await prisma.post.create({
    data: {
      clientId: client.id, authorId: user.id, body: "Scheduled", status: "PUBLISHED",
      targets: { create: { accountId: account.id, platform: "INSTAGRAM", status: "PUBLISHED", externalPostId: "m_scheduled" } },
    },
  });
  const waiting = { ...base, scope: "ONE_POST" as const, mediaId: null, postId: cuePost.id, keywords: ["soon"], dmText: "Now" };
  const waits = await prisma.automationRule.create({ data: { ...waiting, name: "Waits" } });
  const moved = await prisma.automationRule.create({ data: { ...waiting, name: "Moved" } });
  // Someone picks another post for "Moved" while the check is looking up the scheduled one.
  const findTarget = prisma.postTarget.findFirst;
  let lookups = 0;
  prisma.postTarget.findFirst = (async (...args: Parameters<typeof findTarget>) => {
    if (!lookups++) await prisma.automationRule.update({ where: { id: moved.id }, data: { mediaId: "m_live", postId: null } });
    return findTarget(...args);
  }) as unknown as typeof findTarget;
  await pollAccount(account.id);
  prisma.postTarget.findFirst = findTarget;
  const [waited, kept] = await Promise.all([waits.id, moved.id].map((id) => prisma.automationRule.findUniqueOrThrow({ where: { id } })));
  check("a scheduled post's rule gets its Instagram id", waited.mediaId === "m_scheduled", waited);
  check("a post picked during the check isn't overwritten", lookups === 2 && kept.mediaId === "m_live" && kept.postId === null, { lookups, kept });

  media.shift();
  await prisma.automationRule.deleteMany({ where: { id: { in: [waits.id, moved.id] } } });
  await prisma.post.delete({ where: { id: cuePost.id } });

  console.log("\nmissing posts: the page and its buttons");
  const twoDaysAgo = new Date(Date.now() - 2 * 86400_000);
  const setWatched = (data: Prisma.AutomationRuleUncheckedUpdateInput) => prisma.automationRule.update({ where: { id: watched.id }, data });
  const saysGone = async () => (await as(user.email, () => getAutomationsPage())).rules.find((r) => r.id === watched.id)?.postMissing;
  const lastCheck = (at: Date) => prisma.socialAccount.update({ where: { id: account.id }, data: { commentsCheckedAt: at } });
  await lastCheck(new Date());
  await setWatched({ mediaMissingSince: new Date(Date.now() - 31 * 60_000) });
  check("the card says that the post is gone", (await saysGone()) === true);
  await setWatched({ mediaMissingSince: new Date(Date.now() - 29 * 60_000) });
  check("...not in the first half hour", (await saysGone()) === false);
  await setWatched({ mediaMissingSince: twoDaysAgo });
  await lastCheck(twoDaysAgo);
  check("...not after a single answer, however old it is", (await saysGone()) === false);
  await lastCheck(new Date());
  await setWatched({ mediaMissingSince: twoDaysAgo, endsAt: hourAgo });
  check("...not once the campaign is over", (await saysGone()) === false);
  await setWatched({ endsAt: null, enabled: false });
  check("...not while the rule is paused: nobody looks", (await saysGone()) === false);
  unwrap(await as(user.email, () => setAutomationEnabled(watched.id, true)));
  const resumed = await watchedRule();
  check("switching it on forgets the old date", resumed.enabled && resumed.mediaMissingSince === null, resumed);

  const form: AutomationInput = {
    accountId: account.id, name: "Missing post", enabled: true, trigger: "COMMENT", scope: "ONE_POST", media: { id: "m_missing" },
    matchMode: "WORD", fuzzy: false, keywords: ["restore"], replies: [], dmText: "Welcome back", dmVariants: [], rotateEvery: 50,
    oncePerPerson: true, followGate: false, followUpMinutes: 60, holdWords: [], aiModeration: false,
  };
  /** Since when the post counts as gone after the form is saved with these changes. */
  const afterSaving = async (changes: Partial<AutomationInput>, before: Prisma.AutomationRuleUncheckedUpdateInput = {}) => {
    await setWatched({ mediaMissingSince: twoDaysAgo, mediaId: "m_missing", scope: "ONE_POST", nextPost: false, enabled: true, ...before });
    unwrap(await as(user.email, () => saveAutomation(watched.id, { ...form, ...changes })));
    return (await watchedRule()).mediaMissingSince;
  };
  check("saved with the same post, it keeps the date", (await afterSaving({ dmText: "Hello again" }))?.getTime() === twoDaysAgo.getTime());
  check("...also when that was its next post", (await afterSaving({ nextPost: true, media: null }, { nextPost: true }))?.getTime() === twoDaysAgo.getTime());
  check("saved with another post, it forgets it", (await afterSaving({ media: { id: "m_live" } })) === null);
  check("...with any post", (await afterSaving({ scope: "ANY_POST", media: null })) === null);
  check("...with the next post", (await afterSaving({ nextPost: true, media: null })) === null);
  check("...and when that switches it on", (await afterSaving({}, { enabled: false })) === null);

  // On for three weeks, and now told to wait for the next post.
  await afterSaving({ nextPost: true, media: null }, { activeSince: new Date(Date.now() - 21 * 86400_000) });
  media.push({ id: "m_older", timestamp: twoDaysAgo.toISOString() });
  comments.m_older = [comment("c_older", "restore", "older.fan", 0)];
  await pollAccount(account.id);
  check("a post from before that isn't the next one", (await watchedRule()).mediaId === null &&
    (await prisma.automationRun.count({ where: { commentId: "c_older" } })) === 0, await watchedRule());
  const upTo = (length: number) => "a".repeat(length - 1);
  media.push({ id: "m_newer", timestamp: new Date(Date.now() + 1000).toISOString(), caption: `${upTo(300)}🍞` });
  comments.m_newer = [comment("c_newer", `restore ${upTo(2200 - "restore ".length)}🍞`, "newer.fan", 0)];
  const bound = await pollAccount(account.id);
  const newer = await watchedRule();
  check("one from after it is", newer.mediaId === "m_newer" && (await runOf("c_newer")).status === "SENT", { bound, newer });
  check("a long caption and comment are cut before an emoji, not through it", newer.mediaCaption === upTo(300) &&
    (await runOf("c_newer")).commentText.endsWith("a"), newer.mediaCaption?.slice(-5));
  media.splice(-2);
  delete comments.m_older;
  delete comments.m_newer;
  await afterSaving({ media: { id: "m_live", caption: `${upTo(300)}🍞` } });
  check("...also of a post that is picked", (await watchedRule()).mediaCaption === upTo(300));
  const emojiPost = await prisma.post.create({
    data: {
      clientId: client.id, authorId: user.id, body: `${upTo(300)}🍞`, status: "SCHEDULED",
      targets: { create: { accountId: account.id, platform: "INSTAGRAM" } },
    },
  });
  await afterSaving({ media: null, postId: emojiPost.id });
  check("...and of one that is scheduled in Cue", (await watchedRule()).mediaCaption === upTo(300));
  await prisma.post.delete({ where: { id: emojiPost.id } });
  await afterSaving({});
  const start = `${account.displayName}: Instagram error 100: `;
  commentErrors.set("m_missing", { code: 100, message: `${upTo(200 - start.length)}🍞` });
  const longReason = (await runAutomations()).problems[0];
  check("...and of a reason in Admin", longReason === start + upTo(200 - start.length), longReason);
  commentErrors.delete("m_missing");

  const checkNow = () => as(user.email, () => checkCommentsNow(account.id));
  await afterSaving({});
  missingMedia.add("m_missing");
  for (const id of ["m_live", ...Object.keys(comments)]) if (id !== "m_missing") commentErrors.set(id, expiredToken);
  const told = await checkNow();
  check("Check now tells which post is gone, and the error with it", told.ok && told.data.comments === 0 &&
    told.data.missing.flatMap((m) => m.rules.map((r) => r.name)).join() === "Missing post" && /reconnect/i.test(told.data.error ?? ""), told);
  missingMedia.delete("m_missing");
  commentErrors.set("m_missing", expiredToken);
  const refused = await checkNow();
  check("with nothing read and nothing gone, it fails with the reason", !refused.ok && /reconnect/i.test(refused.error), refused);
  commentErrors.clear();
  comments.m_any.pop();
  delete comments.m_live;
  delete comments.m_missing;
  await prisma.automationRun.deleteMany({ where: { commentId: { in: ["c_live", "c_restored", "c_after_vanish", "c_newer"] } } });
  await prisma.automationRule.deleteMany({ where: { id: { in: [watched.id, live.id] } } });

  void ingestComments;

  console.log("\n{username} and plurals");
  check("@{username} doesn't double the @", fill("Sent you a DM, @{username}!", "ana") === "Sent you a DM, @ana!");
  check("{username} gets an @", fill("Hi {username}", "ana") === "Hi @ana");
  check("no username: 'there', with no stray @", fill("Hi @{username}", null) === "Hi there");
  check("a plural matches", matchesKeywords("can I see the menus", ["menu"], "WORD", true));
  check("a different ending doesn't", !matchesKeywords("guided workout?", ["guide"], "WORD", true));
  check("a doubled last letter still does", matchesKeywords("guidee", ["guide"], "WORD", true));

  console.log(`\n${passed} passed, ${failed} failed`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
