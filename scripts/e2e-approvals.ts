/*
 * Approval links + the YouTube rules for the API and the AI connector,
 * against a THROWAWAY local Postgres (route handlers and lib calls, no server):
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:55434/cue_t_approval \
 *   TOKEN_ENC_KEY=<64 hex> npx tsx scripts/e2e-approvals.ts
 * Outbound HTTP is blocked: nothing reaches a real platform or Resend.
 */
import { createHash } from "crypto";

const dbUrl = process.env.DATABASE_URL ?? "";
if (!/@(127\.0\.0\.1|localhost):\d+\/cue_t_[a-z_]*approval/.test(dbUrl)) {
  throw new Error("This test needs the local cue_t_approval database.");
}
globalThis.fetch = (async (input: RequestInfo | URL) => {
  throw new Error(`Unexpected outbound request in the approvals test: ${String(input)}`);
}) as typeof fetch;

import { prisma } from "@/lib/prisma";
import { encrypt } from "@/lib/crypto";
import { generateApiKey } from "@/lib/api";
import {
  applyDecision,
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
import { publishDueTargets } from "@/lib/publish";
import { findTool } from "@/lib/connector/tools";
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

  console.log(`\n${passed} passed, ${failed} failed`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
