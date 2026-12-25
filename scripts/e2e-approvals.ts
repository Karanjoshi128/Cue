/*
 * Approval links + the YouTube rules for the API and the AI connector,
 * against a THROWAWAY local Postgres (route handlers and lib calls, no server):
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:55434/cue_t_approval \
 *   TOKEN_ENC_KEY=<64 hex> npx tsx scripts/e2e-approvals.ts
 * Outbound HTTP is blocked: nothing reaches a real platform or Resend.
 */
import { createHash } from "crypto";
import { readdirSync, readFileSync } from "fs";

const dbUrl = process.env.DATABASE_URL ?? "";
if (!/@(127\.0\.0\.1|localhost):\d+\/cue_t_[a-z_]*approval/.test(dbUrl)) {
  throw new Error("This test needs the local cue_t_approval database.");
}
globalThis.fetch = (async (input: RequestInfo | URL) => {
  throw new Error(`Unexpected outbound request in the approvals test: ${String(input)}`);
}) as typeof fetch;

import { prisma } from "@/lib/prisma";
import { encrypt } from "@/lib/crypto";
import { ApiError, generateApiKey } from "@/lib/api";
import {
  applyDecision,
  approveMany,
  BULK_APPROVE_MAX,
  waitingForApproval,
  approvalLocked,
  contentHash,
  createApprovalLink,
  decideInApp,
  decideOnLink,
  loadReview,
  openEmailedLink,
  postsHeldForApproval,
  resetApprovalIfChanged,
  revokeApprovalLink,
  sendReviewCode,
  trustCookieName,
  verifyTrust,
} from "@/lib/approvals";
import { createPostForUser, postSchema } from "@/lib/posts";
import { publishingOptionsSchema } from "@/lib/publishing-options";
import { publishDueTargets } from "@/lib/publish";
import { findTool, TOOLS } from "@/lib/connector/tools";
import { GET as listClients } from "@/app/api/v1/clients/route";
import { POST as createPost } from "@/app/api/v1/posts/route";
import { GET as getPost } from "@/app/api/v1/posts/[id]/route";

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
async function rejects(name: string, fn: () => Promise<unknown>, match: RegExp) {
  try {
    await fn();
    check(name, false, "did not throw");
  } catch (e) {
    check(name, match.test(e instanceof Error ? e.message : String(e)), e instanceof Error ? e.message : e);
  }
}

const run = Date.now().toString(36);
const ORIGIN = "http://localhost:3100";

async function main() {
  // ---- Setup ----
  const ws = await prisma.workspace.create({ data: { name: `Approvals ${run}`, plan: "AGENCY" } });
  const user = await prisma.user.create({
    data: { email: `owner-${run}@test.local`, name: "Owner", workspaceId: ws.id, role: "ADMIN" },
  });
  await prisma.membership.create({ data: { userId: user.id, workspaceId: ws.id, role: "ADMIN" } });
  const client = await prisma.client.create({ data: { workspaceId: ws.id, name: "Northwind" } });
  const acct = (platform: "YOUTUBE" | "INSTAGRAM" | "LINKEDIN", name: string) =>
    prisma.socialAccount.create({
      data: { clientId: client.id, platform, displayName: name, externalId: `${platform}-${run}`, accessToken: encrypt("tok") },
    });
  const yt = await acct("YOUTUBE", "Northwind Channel");
  const ig = await acct("INSTAGRAM", "@northwind");
  const li = await acct("LINKEDIN", "Northwind Inc");
  const { key, prefix, hash } = generateApiKey();
  await prisma.apiKey.create({ data: { workspaceId: ws.id, userId: user.id, name: "test", prefix, hash } });
  const api = (path: string, init: RequestInit = {}) =>
    new Request(`${ORIGIN}/api/v1${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
    });

  // ---- API: YouTube channel details stay in Cue ----
  console.log("API");
  const clientsRes = await listClients(api("/clients"));
  const clientsJson = (await clientsRes.json()) as { accounts: { platform: string; displayName: string }[] }[];
  const accounts = clientsJson.flatMap((c) => c.accounts);
  check("GET /clients hides the YouTube channel name", accounts.find((a) => a.platform === "YOUTUBE")?.displayName === "YouTube channel");
  check("GET /clients keeps other account names", accounts.find((a) => a.platform === "INSTAGRAM")?.displayName === "@northwind");

  // ---- API: a YouTube post is held for approval ----
  const ytRes = await createPost(
    api("/posts", { method: "POST", body: JSON.stringify({ clientId: client.id, accountIds: [yt.id], body: "Shorts draft", title: "A Short", action: "draft" }) }),
  );
  const ytJson = (await ytRes.json()) as { id: string; status: string; approval: string };
  check("POST /posts (YouTube) is created", ytRes.status === 201, ytJson);
  check("POST /posts (YouTube) comes back PENDING", ytJson.approval === "PENDING", ytJson);
  const ytPost = await prisma.post.findUniqueOrThrow({ where: { id: ytJson.id } });
  check("API YouTube post requires approval", ytPost.requiresApproval && ytPost.createdVia === "api");

  const liRes = await createPost(
    api("/posts", { method: "POST", body: JSON.stringify({ clientId: client.id, accountIds: [li.id], body: "LinkedIn only", action: "draft" }) }),
  );
  const liJson = (await liRes.json()) as { id: string; approval: string };
  check("POST /posts (LinkedIn) publishes directly", liJson.approval === "APPROVED", liJson);

  // "now" + approvalMode approve: due immediately but not published.
  const heldNowRes = await createPost(
    api("/posts", { method: "POST", body: JSON.stringify({ clientId: client.id, accountIds: [li.id], body: "Hold me", action: "now", approvalMode: "approve" }) }),
  );
  const heldNow = (await heldNowRes.json()) as { id: string; status: string; approval: string };
  check("now + approve waits instead of publishing", heldNow.status === "SCHEDULED" && heldNow.approval === "PENDING", heldNow);

  // ---- API: YouTube data is scrubbed from GET /posts/:id ----
  await prisma.postTarget.updateMany({
    where: { postId: ytJson.id },
    data: { permalink: "https://youtu.be/abc", externalPostId: "abc", error: "quotaExceeded: The request cannot be completed", commentId: "c1" },
  });
  const detail = (await (await getPost(api(`/posts/${ytJson.id}`), { params: Promise.resolve({ id: ytJson.id }) })).json()) as {
    targets: { permalink: string | null; externalPostId: string | null; error: string | null; commentId: string | null }[];
  };
  const t0 = detail.targets[0];
  check("GET /posts/:id drops the YouTube link and ids", t0.permalink === null && t0.externalPostId === null && t0.commentId === null, t0);
  check("GET /posts/:id replaces YouTube's error text", !!t0.error && !t0.error.includes("quota"), t0.error);

  // ---- Connector ----
  console.log("Connector");
  const ctx = { user, origin: ORIGIN };
  const lc = (await findTool("list_clients")!.run({}, ctx)) as { clients: { accounts: { platform: string; name: string }[] }[] };
  check("list_clients hides the YouTube channel name", lc.clients[0].accounts.find((a) => a.platform === "YOUTUBE")?.name === "YouTube channel");
  const created = (await findTool("create_post")!.run(
    { clientId: client.id, accountIds: [yt.id, li.id], text: "From Claude", action: "draft", title: "AI Short" },
    ctx,
  )) as { id: string; approval: string; note?: string };
  check("create_post with YouTube is PENDING", created.approval === "PENDING", created);
  check("create_post explains the approval", typeof created.note === "string");
  const cp = await prisma.post.findUniqueOrThrow({ where: { id: created.id } });
  check("connector post is marked connector + requiresApproval", cp.createdVia === "connector" && cp.requiresApproval);
  const gp = (await findTool("get_post")!.run({ postId: ytJson.id }, ctx)) as { targets: { permalink: string | null }[] };
  check("get_post drops the YouTube link", gp.targets[0].permalink === null);

  await prisma.inboxComment.createMany({
    data: [
      { accountId: yt.id, clientId: client.id, platform: "YOUTUBE", externalId: `yt-${run}`, mediaId: "v1", text: "YT question?", postedAt: new Date(), kind: "QUESTION" },
      { accountId: ig.id, clientId: client.id, platform: "INSTAGRAM", externalId: `ig-${run}`, mediaId: "m1", text: "IG question?", postedAt: new Date(), kind: "QUESTION" },
    ],
  });
  // The Reply Desk tools are feature-gated; call them directly.
  const open = (await findTool("list_open_comments")!.run({ questionsOnly: true, limit: 20 }, ctx)) as { comments: { platform: string }[] };
  check("list_open_comments has no YouTube comments", open.comments.length === 1 && open.comments[0].platform === "INSTAGRAM", open.comments);
  const ytComment = await prisma.inboxComment.findFirstOrThrow({ where: { platform: "YOUTUBE", clientId: client.id } });
  await rejects("reply_to_comment refuses YouTube", () => findTool("reply_to_comment")!.run({ commentId: ytComment.id, text: "hi" }, ctx), /YouTube replies/);

  // ---- Approval fingerprint ----
  console.log("Approvals");
  const app = await createPostForUser(
    user,
    postSchema.parse({ clientId: client.id, accountIds: [li.id], body: "Original", action: "schedule", scheduledAt: new Date(Date.now() - 60_000).toISOString(), approvalMode: "approve" }),
  );
  check("composer 'Approve first' holds the post", app.post.requiresApproval && app.post.approval === "PENDING");
  check("a held post isn't published by the sweep", (await publishDueTargets(new Date())).published === 0);
  await decideInApp(user, app.post.id, "APPROVED");
  let row = await prisma.post.findUniqueOrThrow({ where: { id: app.post.id } });
  check("approving in Cue stores the fingerprint", row.approval === "APPROVED" && row.approvedHash === (await contentHash(row.id)));
  check("unchanged approved post isn't held", (await postsHeldForApproval([row.id])).size === 0);
  await prisma.post.update({ where: { id: row.id }, data: { body: "Edited after approval" } });
  check("edit after approval is detected", await resetApprovalIfChanged(row.id));
  row = await prisma.post.findUniqueOrThrow({ where: { id: app.post.id } });
  check("…and the post is back to PENDING", row.approval === "PENDING" && row.approvedHash === null);

  // The publish-time guard catches an edit that skipped the reset.
  await decideInApp(user, row.id, "APPROVED");
  await prisma.post.update({ where: { id: row.id }, data: { body: "Sneaky edit" } });
  const held = await postsHeldForApproval([row.id]);
  check("publish-time guard holds edited content", held.has(row.id));
  check("…and resets it to PENDING", (await prisma.post.findUniqueOrThrow({ where: { id: row.id } })).approval === "PENDING");

  // ---- Links ----
  console.log("Links");
  const share = await createApprovalLink(user, ytJson.id, "Approver@Client.test");
  const token = share.link.split("/approve/")[1];
  check("link is created (email off in tests)", token.length >= 24 && share.emailed === false);
  const review = await loadReview(token);
  check("review page loads", review.state === "open");
  if (review.state !== "open") throw new Error("review not open");
  check("review is for the approver's email (lowercased)", review.email === "approver@client.test");
  check("review shows the YouTube target", review.post.targets[0].platform === "YOUTUBE");

  const link = await prisma.approvalLink.findFirstOrThrow({ where: { postId: ytJson.id } });
  check("link stores only a hash of the token", link.tokenHash !== token && !JSON.stringify(link).includes(token));
  await sendReviewCode(token); // email off: logs in dev
  await rejects("a second code within a minute is refused", () => sendReviewCode(token), /just sent/);

  // Put a known code in place (the real one is only in the email).
  const setCode = (code: string) =>
    prisma.approvalLink.update({
      where: { id: link.id },
      data: { codeHash: createHash("sha256").update(`${link.id}:${code}`).digest("hex"), codeExpiresAt: new Date(Date.now() + 600_000), codeAttempts: 0 },
    });
  await setCode("123456");
  await rejects("wrong code is refused", () => decideOnLink({ token, code: "000000", decision: "APPROVED", expectedHash: review.hash }), /isn't right/);
  check("wrong code counts an attempt", (await prisma.approvalLink.findUniqueOrThrow({ where: { id: link.id } })).codeAttempts === 1);
  await rejects("approving stale content is refused", () => decideOnLink({ token, code: "123456", decision: "APPROVED", expectedHash: "0".repeat(64) }), /changed while/);
  await rejects("changes need a note", () => decideOnLink({ token, code: "123456", decision: "CHANGES_REQUESTED", expectedHash: review.hash }), /what should change/i);
  await rejects("a copied link needs the code", () => decideOnLink({ token, decision: "APPROVED", expectedHash: review.hash }), /6-digit code first/);
  const codeRes = await decideOnLink({ token, code: "123456", decision: "APPROVED", expectedHash: review.hash });
  const approved = await prisma.post.findUniqueOrThrow({ where: { id: ytJson.id } });
  check("link approval approves the post", approved.approval === "APPROVED" && approved.approvedBy === "approver@client.test");
  const ev = await prisma.approvalEvent.findFirstOrThrow({ where: { postId: ytJson.id }, orderBy: { createdAt: "desc" } });
  check("event records who, how and the fingerprint", ev.actorEmail === "approver@client.test" && ev.via === "link" && ev.contentHash === approved.approvedHash);
  await rejects("a code works once", () => decideOnLink({ token, code: "123456", decision: "APPROVED", expectedHash: review.hash }), /expired/);
  check("a right code trusts this browser", !!codeRes.trust && verifyTrust(link, codeRes.trust) === "code" && codeRes.expiresAt?.getTime() === link.expiresAt.getTime());
  check("review page sees the trusted browser", (await loadReview(token, codeRes.trust)).state === "open" && ((await loadReview(token, codeRes.trust)) as { verified: string | null }).verified === "code");
  const again = await decideOnLink({ token, trust: codeRes.trust, decision: "CHANGES_REQUESTED", note: "One more tweak.", expectedHash: review.hash });
  check("trusted browser decides again without a code", !again.trust && (await prisma.post.findUniqueOrThrow({ where: { id: ytJson.id } })).approval === "CHANGES_REQUESTED");
  const evAgain = await prisma.approvalEvent.findFirstOrThrow({ where: { postId: ytJson.id }, orderBy: { createdAt: "desc" } });
  check("…and the event says it was confirmed with a code", evAgain.verifiedBy === "code" && evAgain.actorEmail === "approver@client.test");

  // Too many attempts.
  await setCode("654321");
  for (let i = 0; i < 5; i++) {
    await decideOnLink({ token, code: "111111", decision: "APPROVED", expectedHash: review.hash }).catch(() => {});
  }
  await rejects("five wrong codes lock the code", () => decideOnLink({ token, code: "654321", decision: "APPROVED", expectedHash: review.hash }), /Too many/);

  // Request changes through a second link.
  const share2 = await createApprovalLink(user, created.id, "lead@client.test");
  const token2 = share2.link.split("/approve/")[1];
  const review2 = await loadReview(token2);
  if (review2.state !== "open") throw new Error("review2 not open");
  const link2 = await prisma.approvalLink.findFirstOrThrow({ where: { postId: created.id } });
  await prisma.approvalLink.update({
    where: { id: link2.id },
    data: { codeHash: createHash("sha256").update(`${link2.id}:222222`).digest("hex"), codeExpiresAt: new Date(Date.now() + 600_000) },
  });
  await decideOnLink({ token: token2, code: "222222", decision: "CHANGES_REQUESTED", note: "Shorter title, please.", expectedHash: review2.hash });
  const changed = await prisma.post.findUniqueOrThrow({ where: { id: created.id } });
  check("link can request changes", changed.approval === "CHANGES_REQUESTED" && changed.approvedHash === null);

  // ---- Hybrid: one click from the emailed button ----
  console.log("Emailed button");
  const logged: string[] = [];
  const info = console.info;
  console.info = (...a: unknown[]) => void logged.push(a.join(" "));
  const share3 = await createApprovalLink(user, created.id, "owner@client.test");
  console.info = info;
  const token3 = share3.link.split("/approve/")[1];
  const emailed = logged.join("\n").match(/\/approve\/e\/([A-Za-z0-9_-]+)/)?.[1] ?? "";
  check("the email gets its own link, not the copyable one", emailed.length >= 24 && emailed !== token3);
  const link3 = await prisma.approvalLink.findFirstOrThrow({ where: { postId: created.id, email: "owner@client.test" } });
  check("only a hash of the email link is stored", !!link3.emailTokenHash && !JSON.stringify(link3).includes(emailed));
  const opened = await openEmailedLink(emailed);
  check("emailed button goes to the normal review page", opened.to === `/approve/${token3}`);
  check("emailed button trusts this browser for this link only", !!opened.trust && opened.trust.name === trustCookieName(token3) && opened.trust.options.httpOnly && opened.trust.options.path === "/approve");
  const trust3 = opened.trust!.value;
  const r3 = (await loadReview(token3, trust3)) as { state: string; verified: string | null; hash: string };
  check("review page knows it came from the email", r3.state === "open" && r3.verified === "email-link");
  check("without the cookie the page isn't trusted", ((await loadReview(token3)) as { verified: string | null }).verified === null);
  await rejects("a tampered cookie is refused", () => decideOnLink({ token: token3, trust: trust3.slice(0, -2) + "xx", decision: "APPROVED", expectedHash: r3.hash }), /6-digit code first/);
  await rejects("one link's cookie doesn't work on another", () => decideOnLink({ token, trust: trust3, decision: "APPROVED", expectedHash: review.hash }), /6-digit code first/);
  await rejects("the copied link's token can't pose as the email link", async () => {
    const r = await openEmailedLink(token3);
    if (!r.trust) throw new Error("no trust");
  }, /no trust/);
  const one = await decideOnLink({ token: token3, trust: trust3, decision: "APPROVED", expectedHash: r3.hash });
  check("one click approves from the email", !one.trust && (await prisma.post.findUniqueOrThrow({ where: { id: created.id } })).approval === "APPROVED");
  const ev3 = await prisma.approvalEvent.findFirstOrThrow({ where: { postId: created.id }, orderBy: { createdAt: "desc" } });
  check("event records the email and that it came from the email", ev3.actorEmail === "owner@client.test" && ev3.via === "link" && ev3.verifiedBy === "email-link" && ev3.linkId === link3.id);
  check("garbage email link goes to the invalid page", (await openEmailedLink("nope")).to === "/approve/invalid");
  await revokeApprovalLink(user, link3.id);
  check("revoked: emailed button no longer trusts", !(await openEmailedLink(emailed)).trust);
  await rejects("revoked: the cookie stops working", () => decideOnLink({ token: token3, trust: trust3, decision: "APPROVED", expectedHash: r3.hash }), /no longer works/);

  // Revoked and expired links.
  await revokeApprovalLink(user, link2.id);
  check("revoked link no longer opens", (await loadReview(token2)).state === "revoked");
  await prisma.approvalLink.update({ where: { id: link.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
  check("expired link no longer opens", (await loadReview(token)).state === "expired");
  check("garbage token is invalid", (await loadReview("not-a-token")).state === "invalid");

  // Other workspaces can't touch it.
  const ws2 = await prisma.workspace.create({ data: { name: `Other ${run}` } });
  const intruder = await prisma.user.create({ data: { email: `intruder-${run}@test.local`, workspaceId: ws2.id, role: "ADMIN" } });
  await rejects("another workspace can't share the post", () => createApprovalLink(intruder, ytJson.id, "x@y.test"), /not found/i);
  await rejects("another workspace can't approve it", () => decideInApp(intruder, ytJson.id, "APPROVED"), /not found/i);

  // applyDecision directly with a mismatched hash.
  await rejects("applyDecision checks the expected fingerprint", () =>
    applyDecision({ postId: ytJson.id, decision: "APPROVED", actorEmail: "a@b.test", via: "app", expectedHash: "f".repeat(64) }), /changed while/);

  // ---- Admin switch: an exempt person skips the YouTube rule completely ----
  console.log("Exempt person");
  const trusted = await prisma.user.create({
    data: { email: `trusted-${run}@test.local`, workspaceId: ws.id, role: "ADMIN", youtubeRuleExempt: true },
  });
  await prisma.membership.create({ data: { userId: trusted.id, workspaceId: ws.id, role: "ADMIN" } });
  const k2 = generateApiKey();
  await prisma.apiKey.create({ data: { workspaceId: ws.id, userId: trusted.id, name: "trusted", prefix: k2.prefix, hash: k2.hash } });
  const api2 = (path: string, init: RequestInit = {}) =>
    new Request(`${ORIGIN}/api/v1${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${k2.key}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
    });
  const c2 = (await (await listClients(api2("/clients"))).json()) as { accounts: { platform: string; displayName: string }[] }[];
  check("exempt: GET /clients shows the real channel name", c2.flatMap((c) => c.accounts).find((a) => a.platform === "YOUTUBE")?.displayName === "Northwind Channel");
  const ex = (await (await createPost(
    api2("/posts", { method: "POST", body: JSON.stringify({ clientId: client.id, accountIds: [yt.id], body: "Pipeline Short", title: "Short", action: "draft" }) }),
  )).json()) as { id: string; approval: string };
  check("exempt: API YouTube post publishes directly", ex.approval === "APPROVED", ex);
  const exRow = await prisma.post.findUniqueOrThrow({ where: { id: ex.id } });
  check("exempt: post is not held", !exRow.requiresApproval && exRow.createdVia === "api");
  const exAsk = (await (await createPost(
    api2("/posts", { method: "POST", body: JSON.stringify({ clientId: client.id, accountIds: [yt.id], body: "Ask first", title: "Short", action: "draft", approvalMode: "approve" }) }),
  )).json()) as { approval: string };
  check("exempt: approvalMode approve still holds", exAsk.approval === "PENDING", exAsk);
  const d2 = (await (await getPost(api2(`/posts/${ytJson.id}`), { params: Promise.resolve({ id: ytJson.id }) })).json()) as {
    targets: { permalink: string | null }[];
  };
  check("exempt: GET /posts/:id keeps the YouTube link", d2.targets[0].permalink === "https://youtu.be/abc", d2.targets[0]);
  const ctx2 = { user: trusted, origin: ORIGIN };
  const lc2 = (await findTool("list_clients")!.run({}, ctx2)) as { clients: { accounts: { platform: string; name: string }[] }[] };
  check("exempt: list_clients shows the channel name", lc2.clients[0].accounts.find((a) => a.platform === "YOUTUBE")?.name === "Northwind Channel");
  const cr2 = (await findTool("create_post")!.run({ clientId: client.id, accountIds: [yt.id], text: "AI Short", action: "draft", title: "AI" }, ctx2)) as { approval: string };
  check("exempt: create_post with YouTube is not held", cr2.approval === "APPROVED", cr2);
  const gp2 = (await findTool("get_post")!.run({ postId: ytJson.id }, ctx2)) as { targets: { permalink: string | null }[] };
  check("exempt: get_post keeps the YouTube link", gp2.targets[0].permalink === "https://youtu.be/abc");
  const open2 = (await findTool("list_open_comments")!.run({ questionsOnly: true, limit: 20 }, ctx2)) as { comments: { platform: string }[] };
  check("exempt: list_open_comments includes YouTube", open2.comments.some((c) => c.platform === "YOUTUBE"), open2.comments);
  let replyErr = "";
  try {
    await findTool("reply_to_comment")!.run({ commentId: ytComment.id, text: "hi" }, ctx2);
  } catch (e) {
    replyErr = e instanceof Error ? e.message : String(e);
  }
  check("exempt: reply_to_comment doesn't refuse YouTube", !/YouTube replies/.test(replyErr), replyErr);
  check("rule helpers: exempt unlocks, others stay locked", !approvalLocked("api", ["YOUTUBE"], true) && approvalLocked("api", ["YOUTUBE"], false));
  // The original (non-exempt) key is still under the rule.
  const still = (await (await createPost(
    api("/posts", { method: "POST", body: JSON.stringify({ clientId: client.id, accountIds: [yt.id], body: "Still held", title: "S", action: "draft" }) }),
  )).json()) as { approval: string };
  check("non-exempt teammate is still held", still.approval === "PENDING", still);

  // ---- Approve all ----
  console.log("Approve all");
  check("no connector tool is named like an approval", TOOLS.every((tool) => !/approv/i.test(tool.name)));
  const reaches = ["src/app/api", "src/lib/connector", "src/lib/mobile"].flatMap((dir) =>
    readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f)).map((f) => `${dir}/${f}`));
  const deciders = reaches.filter((f) =>
    /approveMany|approveWaiting|applyDecision|decideInApp|decideOnLink|submitReviewDecision|setApproval|updatePost\b/.test(readFileSync(f, "utf8")));
  check("nothing in the API, connector or mobile API refers to a function that approves", reaches.length > 20 && deciders.length === 0, deciders);
  const otherClient = await prisma.client.create({ data: { workspaceId: ws.id, name: "Second client" } });
  const foreignClient = await prisma.client.create({ data: { workspaceId: ws2.id, name: "Outside" } });
  const page = async (clientId: string, platform: "LINKEDIN" | "YOUTUBE", displayName: string) =>
    prisma.socialAccount.create({
      data: { clientId, platform, displayName, externalId: `${displayName}-${run}`, accessToken: encrypt("tok") },
    });
  const secondLi = await page(otherClient.id, "LINKEDIN", "Second Inc");
  const secondYt = await page(otherClient.id, "YOUTUBE", "Second Channel");
  const outsideLi = await page(foreignClient.id, "LINKEDIN", "Outside Inc");
  const scheduled = (clientId: string, minutes: number) =>
    prisma.post.create({
      data: {
        clientId,
        authorId: clientId === foreignClient.id ? intruder.id : user.id,
        body: `Scheduled ${minutes}`,
        status: "SCHEDULED",
        scheduledAt: new Date(Date.now() + minutes * 60_000),
        approval: "PENDING",
        requiresApproval: true,
        targets: { create: { accountId: clientId === foreignClient.id ? outsideLi.id : secondLi.id, platform: "LINKEDIN" } },
      },
    });
  const later = await scheduled(otherClient.id, 30);
  const earlier = await scheduled(otherClient.id, 10);
  const edited = await scheduled(otherClient.id, 20);
  const foreign = await scheduled(foreignClient.id, 5);
  const item = async (id: string) => ({
    id,
    hash: (await contentHash(id))!,
    scheduledAt: (await prisma.post.findUniqueOrThrow({ where: { id } })).scheduledAt!,
    sentTo: [] as string[],
  });
  const first = await item(earlier.id);
  const outside = await item(foreign.id);
  try {
    await approveMany(user, [first]);
    check("off by default refuses approval", false);
  } catch (e) {
    check("off by default refuses approval with 403", e instanceof ApiError && e.status === 403);
  }
  const untouched = await prisma.post.findUniqueOrThrow({ where: { id: earlier.id }, include: { approvalEvents: true } });
  check("flag off leaves the post and history alone", untouched.approval === "PENDING" && untouched.approvalEvents.length === 0);

  await prisma.workspace.update({ where: { id: ws.id }, data: { earlyFeatures: ["bulk_approve"] } });
  const excluded = await scheduled(otherClient.id, 1);
  const done = await scheduled(otherClient.id, 2);
  await decideInApp(user, excluded.id, "CHANGES_REQUESTED");
  await decideInApp(user, done.id, "APPROVED");
  const draft = await scheduled(otherClient.id, 3);
  await prisma.post.update({ where: { id: draft.id }, data: { status: "DRAFT" } });
  const unscheduled = await scheduled(otherClient.id, 4);
  await prisma.post.update({ where: { id: unscheduled.id }, data: { scheduledAt: null } });
  const disconnected = await scheduled(otherClient.id, 6);
  await prisma.postTarget.deleteMany({ where: { postId: disconnected.id } });

  const all = await waitingForApproval(ws.id);
  check("only scheduled, dated, pending posts with an account, across this workspace", all.total === 5 && all.items.length === 5 &&
    all.items.every((p) => [earlier.id, edited.id, later.id, row.id, heldNow.id].includes(p.id)), all.items.map((p) => p.id));
  const list = await waitingForApproval(ws.id, otherClient.id);
  check("client filter and soonest first", list.total === 3 &&
    list.items.map((p) => p.id).join() === [earlier.id, edited.id, later.id].join());
  check("the display fields do not change a fingerprint", list.items[0].hash === first.hash);
  check("another workspace's client returns nothing", (await waitingForApproval(ws.id, foreignClient.id)).total === 0);
  const original = (await waitingForApproval(ws.id, client.id)).items;
  const latest = await prisma.post.findUniqueOrThrow({ where: { id: row.id } });
  check("review includes the account and the full caption", original.some((p) =>
    p.id === row.id && p.body === latest.body && p.accounts[0]?.displayName === li.displayName));

  await prisma.post.update({ where: { id: edited.id }, data: { body: "Edited while reviewing" } });
  const selection = [...list.items, ...original, outside];
  const batch = await approveMany(user, selection);
  check("only the changed and foreign posts are skipped", batch.approved.length === 4 && batch.skipped.length === 2 &&
    batch.skipped.includes(edited.id) && batch.skipped.includes(foreign.id), batch);
  const skipped = await prisma.post.findMany({
    where: { id: { in: [edited.id, foreign.id] } }, include: { approvalEvents: true },
  });
  check("both skipped posts stay pending with no event", skipped.length === 2 &&
    skipped.every((p) => p.approval === "PENDING" && !p.approvedHash && !p.approvalEvents.length));
  const approvedRows = await prisma.post.findMany({
    where: { id: { in: batch.approved } }, include: { approvalEvents: { where: { via: "bulk" } } },
  });
  const reviewed = new Map(selection.map((p) => [p.id, p.hash]));
  check("approvals store the actor, time and reviewed fingerprint", approvedRows.length === 4 && approvedRows.every((p) =>
    p.approval === "APPROVED" && p.approvedBy === (user.name || user.email) && p.approvedAt && p.approvedHash === reviewed.get(p.id)));
  check("one bulk event per approval with the same actor and fingerprint", approvedRows.every((p) =>
    p.approvalEvents.length === 1 && p.approvalEvents[0].actorEmail === user.email &&
    p.approvalEvents[0].decision === "APPROVED" && p.approvalEvents[0].contentHash === p.approvedHash));
  check("bulk-approved posts pass the publish check", (await postsHeldForApproval(batch.approved)).size === 0);

  const moved = await scheduled(otherClient.id, 40);
  const seen = await item(moved.id);
  await prisma.post.update({ where: { id: moved.id }, data: { scheduledAt: new Date(Date.now() + 5 * 60_000) } });
  const late = await approveMany(user, [seen]);
  const movedNow = await prisma.post.findUniqueOrThrow({ where: { id: moved.id }, include: { approvalEvents: true } });
  check("a post moved to another time since is skipped, not approved", late.approved.length === 0 &&
    late.skipped.join() === moved.id && movedNow.approval === "PENDING" && movedNow.approvalEvents.length === 0, late);

  const shared = await scheduled(otherClient.id, 42);
  const beforeShare = await item(shared.id);
  await createApprovalLink(user, shared.id, "late@brand.test");
  const early = await approveMany(user, [beforeShare]);
  check("a post sent to a client since is skipped, not approved over them", early.skipped.join() === shared.id &&
    (await prisma.post.findUniqueOrThrow({ where: { id: shared.id } })).approval === "PENDING", early);
  const knowing = await approveMany(user, [{ ...beforeShare, sentTo: ["late@brand.test"] }]);
  check("once the list says who it's with, the person can still approve it", knowing.approved.join() === shared.id, knowing);

  // A database error on one post: rolled back and reported, and the others still go through.
  const broken = await scheduled(otherClient.id, 41);
  await prisma.$executeRawUnsafe(`create function fail_one() returns trigger language plpgsql as $$ begin
    if new."postId" = '${broken.id}' then raise exception 'test failure'; end if; return new; end $$`);
  await prisma.$executeRawUnsafe(`create trigger fail_one before insert on "ApprovalEvent" for each row execute function fail_one()`);
  const partial = await approveMany(user, [await item(broken.id), await item(moved.id)]);
  await prisma.$executeRawUnsafe(`drop trigger fail_one on "ApprovalEvent"`);
  await prisma.$executeRawUnsafe(`drop function fail_one()`);
  check("a post that can't be saved is reported as failed, not skipped, and the rest go through",
    partial.failed.join() === broken.id && partial.approved.join() === moved.id && partial.skipped.length === 0, partial);
  const undone = await prisma.post.findUniqueOrThrow({ where: { id: broken.id } });
  check("the failed post is still waiting, not half approved", undone.approval === "PENDING" && !undone.approvedHash);
  await prisma.post.delete({ where: { id: broken.id } });

  // Everything that will be published has to be on the list.
  const longBody = `Start ${"word ".repeat(400)}end`;
  const full = await prisma.post.create({
    data: {
      clientId: otherClient.id, authorId: user.id, body: longBody, title: "Full", firstComment: "First!",
      status: "SCHEDULED", scheduledAt: new Date(Date.now() + 7 * 60_000), approval: "PENDING", requiresApproval: true,
      youtubeTags: ["a", "b"],
      publishOptions: { youtube: { defaultLanguage: "en", localizations: { hi: { title: "T", description: "D" } } } },
      targets: { create: [
        { accountId: secondYt.id, platform: "YOUTUBE" },
        { accountId: secondLi.id, platform: "LINKEDIN", bodyOverride: "For LinkedIn" },
      ] },
      media: { create: [
        { type: "VIDEO", url: "https://m.test/v.mp4", storageKey: "v.mp4", sortOrder: 0 },
        { type: "IMAGE", url: "https://m.test/c.jpg", storageKey: "c.jpg", role: "COVER", sortOrder: 1 },
      ] },
    },
  });
  const typed = (minutes: number, data: object) =>
    scheduled(otherClient.id, minutes).then((p) => prisma.post.update({ where: { id: p.id }, data }));
  const linked = await typed(8, { link: { url: "https://example.com/guide", title: "Guide" } });
  const polled = await typed(9, { poll: { question: "Tea or coffee?", options: ["Tea", "Coffee"] } });
  const pdf = await typed(11, { media: { create: { type: "DOCUMENT", url: "https://m.test/d.pdf", storageKey: "d.pdf", title: "Deck.pdf" } } });
  const untitled = await typed(12, { media: { create: { type: "DOCUMENT", url: "https://m.test/e.pdf", storageKey: "e.pdf" } } });
  await createApprovalLink(user, linked.id, "client@brand.test");
  await createApprovalLink(user, polled.id, "gone@brand.test");
  await prisma.approvalLink.updateMany({ where: { postId: polled.id }, data: { revokedAt: new Date() } });
  await createApprovalLink(user, pdf.id, "old@brand.test");
  await prisma.approvalLink.updateMany({ where: { postId: pdf.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
  const shown = new Map((await waitingForApproval(ws.id, otherClient.id)).items.map((p) => [p.id, p]));
  const f = shown.get(full.id)!;
  check("the list's fingerprint matches the publisher's on a post with accounts, a cover and options", f.hash === await contentHash(full.id));
  check("the list has the whole caption, the per-account text, the first comment and the cover", f.body === longBody &&
    f.firstComment === "First!" && f.preview?.url === "https://m.test/c.jpg" && f.mediaCount === 1 &&
    f.accounts.find((a) => a.platform === "LINKEDIN")?.bodyOverride === "For LinkedIn" &&
    f.accounts.find((a) => a.platform === "YOUTUBE")?.bodyOverride === null, f);
  check("YouTube visibility left unset shows as public, and other settings are named", f.youtubePrivacy === "public" &&
    f.otherSettings.join("|") === "translations (hi)|2 YouTube tags|language en", f.otherSettings);
  check("a link card, a poll and a document are on the list", shown.get(linked.id)?.link?.url === "https://example.com/guide" &&
    shown.get(polled.id)?.poll?.options.join() === "Tea,Coffee" && shown.get(pdf.id)?.document === "Deck.pdf" &&
    shown.get(untitled.id)?.document === "Document");
  check("only an open link counts as waiting for someone outside", shown.get(linked.id)?.sentTo.join() === "client@brand.test" &&
    shown.get(polled.id)?.sentTo.length === 0 && shown.get(pdf.id)?.sentTo.length === 0);
  // One value per publishing option that changes something. A new option has to be added here and named on the list.
  const optionSamples: Record<string, Record<string, unknown>> = {
    instagram: {
      trialReel: "MANUAL", aiGenerated: true, placement: "STORY", shareToFeed: false, thumbOffset: 0,
      audioName: "Song", collaborators: ["ann"], locationId: "123",
    },
    youtube: {
      madeForKids: true, containsSyntheticMedia: true, notifySubscribers: false, publicStatsViewable: false,
      embeddable: false, license: "creativeCommon", defaultLanguage: "en", recordingDate: "2026-12-01T00:00:00.000Z",
      localizations: { hi: { title: "T", description: "D" } },
    },
    linkedin: {
      visibility: "CONNECTIONS", disableReshares: true, videoTitle: "Video",
      captionsSrt: "1\n00:00:00,000 --> 00:00:01,000\nHi",
    },
  };
  const options = Object.entries(publishingOptionsSchema.shape).flatMap(([platform, group]) =>
    Object.keys(group.unwrap().shape).map((key) => ({ platform, key })));
  const settingsOf = async (data: object) => {
    await prisma.post.update({ where: { id: full.id }, data: { youtubeTags: [], ...data } });
    return (await waitingForApproval(ws.id, otherClient.id)).items.find((p) => p.id === full.id)!.otherSettings;
  };
  const unnamed: string[] = [];
  for (const { platform, key } of options) {
    const value = optionSamples[platform]?.[key];
    const names = value === undefined ? [] : await settingsOf({ publishOptions: { [platform]: { [key]: value } } });
    if (names.length !== 1) unnamed.push(`${platform}.${key}`);
  }
  check("every publishing option is named on the list", options.length > 0 && unnamed.length === 0, unnamed);
  check("a category other than the default is named, and the default isn't",
    (await settingsOf({ publishOptions: {}, youtubeCategoryId: "24" })).join() === "YouTube category Entertainment" &&
    (await settingsOf({ publishOptions: {}, youtubeCategoryId: "22" })).length === 0);
  await prisma.post.update({ where: { id: full.id }, data: { publishOptions: { unknown: true } } });
  check("options that can't be read don't break the list", (await waitingForApproval(ws.id, otherClient.id)).items.some((p) => p.id === full.id));
  await prisma.post.deleteMany({ where: { id: { in: [full.id, linked.id, polled.id, pdf.id, untitled.id] } } });

  const repeat = await approveMany(user, selection);
  check("a repeat approves nothing", repeat.approved.length === 0 && repeat.skipped.length === selection.length);
  check("a repeat adds no events", await prisma.approvalEvent.count({
    where: { postId: { in: selection.map((p) => p.id) }, via: "bulk" },
  }) === 4);
  await prisma.post.update({ where: { id: earlier.id }, data: { body: "Edited after bulk approval" } });
  check("editing a bulk-approved post resets it", await resetApprovalIfChanged(earlier.id));
  const reset = await prisma.post.findUniqueOrThrow({ where: { id: earlier.id } });
  check("the edit is pending again", reset.approval === "PENDING" && reset.approvedHash === null);

  await prisma.post.createMany({
    data: Array.from({ length: BULK_APPROVE_MAX }, (_, i) => ({
      clientId: otherClient.id,
      authorId: user.id,
      body: `Pending ${i}`,
      status: "SCHEDULED" as const,
      approval: "PENDING" as const,
      scheduledAt: new Date(Date.now() + (60 + i) * 60_000),
    })),
  });
  const bare = await prisma.post.findMany({ where: { body: { startsWith: "Pending " }, clientId: otherClient.id }, select: { id: true } });
  await prisma.postTarget.createMany({ data: bare.map((p) => ({ postId: p.id, accountId: secondLi.id, platform: "LINKEDIN" as const })) });
  const capped = await waitingForApproval(ws.id, otherClient.id);
  check("the list stops at 100 and counts all waiting posts",
    capped.items.length === 100 && capped.total === 102 && capped.items[0].id === earlier.id);

  console.log(`\n${passed} passed, ${failed} failed`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
