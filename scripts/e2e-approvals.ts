/*
 * Approval links + the YouTube rules for the API and the AI connector,
 * against a THROWAWAY local Postgres (route handlers and lib calls, no server):
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:55434/cue_t_approval \
 *   TOKEN_ENC_KEY=<64 hex> npx tsx scripts/e2e-approvals.ts
 * Outbound HTTP is blocked: nothing reaches a real platform or Resend.
 */
import { createHash, randomUUID } from "crypto";
import { readdirSync, readFileSync } from "fs";
import { createServer } from "http";
import type { AddressInfo } from "net";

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
  hashPostContent,
  holdExemptedPosts,
  loadReview,
  openEmailedLink,
  postsHeldForApproval,
  resetApprovalIfChanged,
  reviewOf,
  revokeApprovalLink,
  sendReviewCode,
  signTrust,
  trustCookieName,
  verifyTrust,
} from "@/lib/approvals";
import { createPostForUser, postSchema } from "@/lib/posts";
import { measureMedia } from "@/lib/media";
import { publishingOptionsSchema } from "@/lib/publishing-options";
import { publishDueTargets, publishPostNow, rollUpPostStatus } from "@/lib/publish";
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
  // A stand-in for Cue's server disk. It only says when each file was last written.
  const written = new Map<string, number>();
  let diskDelay = 0;
  const disk = createServer((req, res) => setTimeout(() => {
    const at = written.get((req.url ?? "").split("?")[0].replace("/media/", ""));
    if (at === undefined) res.writeHead(404).end();
    else res.writeHead(200, { "Content-Length": 5, "Last-Modified": new Date(at).toUTCString() }).end();
  }, diskDelay));
  await new Promise<void>((ready) => disk.listen(0, "127.0.0.1", ready));
  Object.assign(process.env, {
    MEDIA_DISK_ENDPOINT: `http://127.0.0.1:${(disk.address() as AddressInfo).port}`, MEDIA_DISK_INTERNAL_ENDPOINT: "",
    MEDIA_DISK_BUCKET: "media", MEDIA_DISK_ACCESS_KEY_ID: "test", MEDIA_DISK_SECRET_ACCESS_KEY: "test",
    MEDIA_DISK_PUBLIC_URL: "https://disk.test",
  });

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
  const ctx = { user, caller: user.id, origin: ORIGIN };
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

  // The same rules when requests arrive together.
  const said = (results: PromiseSettledResult<unknown>[], text: RegExp) =>
    results.filter((r) => r.status === "rejected" && text.test(String(r.reason))).length;
  await setCode("654321");
  const guesses = await Promise.allSettled(Array.from({ length: 30 }, (_, i) =>
    decideOnLink({ token, code: String(100000 + i), decision: "APPROVED", expectedHash: review.hash })));
  check("30 guesses at once: five are tried, the rest refused", said(guesses, /isn't right/) === 5 && said(guesses, /Too many/) === 25, guesses.map((g) => g.status === "rejected" && String(g.reason)));
  await rejects("...and the right code no longer works", () => decideOnLink({ token, code: "654321", decision: "APPROVED", expectedHash: review.hash }), /Too many/);
  await setCode("654321");
  for (let i = 0; i < 6; i++) {
    await decideOnLink({ token, code: "654321", decision: "APPROVED", expectedHash: "0".repeat(64) }).catch(() => {});
  }
  await rejects("a right code doesn't run out when the post changed", () => decideOnLink({ token, code: "654321", decision: "CHANGES_REQUESTED", expectedHash: review.hash }), /what should change/i);
  await setCode("654321");
  const tries: PromiseSettledResult<unknown>[] = [];
  for (const code of ["111111", "111112", "111113", "111114", "654321", "111115", "111116", "111117"]) {
    tries.push(...(await Promise.allSettled([decideOnLink({ token, code, decision: "APPROVED", expectedHash: "0".repeat(64) })])));
  }
  check("...and doesn't bring new tries for wrong ones", said(tries, /isn't right/) === 5 && said(tries, /changed while/) === 1 && said(tries.slice(-2), /Too many/) === 2, tries.map((t) => t.status === "rejected" && String(t.reason)));
  // A guess that was read just before a new code replaced the old one.
  await setCode("654321");
  const links = prisma.approvalLink;
  const { updateMany } = links;
  Object.assign(links, {
    updateMany: async (a: Parameters<typeof updateMany>[0]) => {
      Object.assign(links, { updateMany });
      await setCode("999999");
      return updateMany.call(links, a);
    },
  });
  await rejects("a guess at an old code is refused", () => decideOnLink({ token, code: "111111", decision: "APPROVED", expectedHash: review.hash }), /Too many/);
  check("...and doesn't cost the new one a try", (await links.findUniqueOrThrow({ where: { id: link.id } })).codeAttempts === 0);
  await prisma.approvalLink.update({ where: { id: link.id }, data: { codeSentAt: new Date(Date.now() - 120_000), codesInWindow: 0 } });
  const asked = await Promise.allSettled(Array.from({ length: 10 }, () => sendReviewCode(token)));
  check("ten requests for a code at once: one is sent", asked.filter((r) => r.status === "fulfilled").length === 1 && said(asked, /just sent/) === 9, asked.map((a) => a.status));
  // In production, with an email service that is down.
  await setCode("654321");
  await links.update({ where: { id: link.id }, data: { codeSentAt: new Date(Date.now() - 120_000), codeAttempts: 2 } });
  const mode = process.env.NODE_ENV;
  Object.assign(process.env, { NODE_ENV: "production" });
  const down = await Promise.allSettled([sendReviewCode(token)]);
  down.push(...(await Promise.allSettled([sendReviewCode(token)])));
  Object.assign(process.env, { NODE_ENV: mode });
  check("a code that can't be sent: said each time, never \"just sent\"", said(down, /couldn't send the code/) === 2, down.map((d) => d.status === "rejected" && String(d.reason)));
  const unsent = await links.findUniqueOrThrow({ where: { id: link.id } });
  check("...and the earlier code stays as it was", unsent.codeHash === createHash("sha256").update(`${link.id}:654321`).digest("hex") && unsent.codeAttempts === 2 && unsent.codesInWindow === 1, unsent);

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
  const ctx2 = { user: trusted, caller: trusted.id, origin: ORIGIN };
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
    f.otherSettings.join("|") === "YouTube tags a, b|language en", f.otherSettings);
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
    const shown = (await waitingForApproval(ws.id, otherClient.id)).items.find((p) => p.id === full.id)!;
    return [...shown.otherSettings, ...shown.otherTexts.map((t) => `${t.label}|${t.text}`)];
  };
  const unnamed: string[] = [];
  for (const { platform, key } of options) {
    const value = optionSamples[platform]?.[key];
    const names = value === undefined ? [] : await settingsOf({ publishOptions: { [platform]: { [key]: value } } });
    if (names.length !== 1) unnamed.push(`${platform}.${key}`);
  }
  check("every publishing option is named on the list", options.length > 0 && unnamed.length === 0, unnamed);
  check("translations are shown in full, whatever the language code",
    (await settingsOf({ publishOptions: { youtube: { localizations: {
      hi: { title: "T", description: "D" }, "en-a1": { title: "T2", description: "" },
    } } } })).join() === "In Hindi|T\nD,In en-a1|T2");
  check("a captions file is shown, not just mentioned",
    (await settingsOf({ publishOptions: { linkedin: { captionsSrt: optionSamples.linkedin.captionsSrt } } })).join() ===
      `LinkedIn captions|${optionSamples.linkedin.captionsSrt}`);
  check("a category other than the default is named, and the default isn't",
    (await settingsOf({ publishOptions: {}, youtubeCategoryId: "24" })).join() === "YouTube category Entertainment" &&
    (await settingsOf({ publishOptions: {}, youtubeCategoryId: "22" })).length === 0);
  const picture = (n: number, data: object = {}) =>
    ({ type: "IMAGE" as const, url: `https://m.test/${n}.jpg`, storageKey: `${n}.jpg`, sortOrder: n, ...data });
  const album = async (...files: ReturnType<typeof picture>[]) => {
    const { id } = await typed(14, { media: { create: files } });
    const link = (await createApprovalLink(user, id, "client@brand.test")).link.split("/approve/")[1];
    const [row, page] = [(await waitingForApproval(ws.id, otherClient.id)).items.find((p) => p.id === id)!, await loadReview(link)];
    await prisma.post.delete({ where: { id } });
    return [row.otherSettings, page.state === "open" ? page.post.otherSettings : []].map((s) => s.join("|"));
  };
  const details = { altText: "A loaf on a table", userTags: [{ username: "ann", x: 0.5, y: 0.5 }] };
  check("one picture's tags and description are shown", (await album(picture(1, details), picture(9, { role: "COVER", altText: "Never sent" })))
    .every((s) => s === 'people tagged @ann|image description "A loaf on a table"'));
  const [onFirst, onSecond] = [await album(picture(1, details), picture(2)), await album(picture(1), picture(2, details))];
  check("…and with several, whose they are", onFirst.every((s) => s === 'file 1: people tagged @ann|file 1: image description "A loaf on a table"') &&
    onSecond.every((s) => s === 'file 2: people tagged @ann|file 2: image description "A loaf on a table"'), { onFirst, onSecond });
  const onLinkedIn = await typed(13, { firstComment: "Never posted there" });
  check("a first comment is shown only where Cue posts it",
    f.firstComment === "First!" && (await waitingForApproval(ws.id, otherClient.id)).items.find((p) => p.id === onLinkedIn.id)?.firstComment === null);
  const linkedInLink = await loadReview((await createApprovalLink(user, onLinkedIn.id, "client@brand.test")).link.split("/approve/")[1]);
  check("…also on the link's page", linkedInLink.state === "open" && linkedInLink.post.targets.every((t) => t.firstComment === null));
  await prisma.post.delete({ where: { id: onLinkedIn.id } });
  await prisma.post.update({ where: { id: full.id }, data: { publishOptions: { unknown: true } } });
  check("options that can't be read don't break the list", (await waitingForApproval(ws.id, otherClient.id)).items.some((p) => p.id === full.id));
  // The Queue's cards load whole rows, not just the fields that count.
  const asQueue = (id: string) => prisma.post.findUniqueOrThrow({
    where: { id },
    include: {
      client: true, comments: true,
      media: { orderBy: { sortOrder: "asc" } },
      targets: { orderBy: { accountId: "asc" }, include: { account: true } },
    },
  });
  const cards = await Promise.all([full.id, linked.id, polled.id, pdf.id].map(async (id) =>
    reviewOf(await asQueue(id)).hash === (await contentHash(id))));
  check("a Queue card's fingerprint matches the publisher's", cards.every(Boolean), cards);
  await prisma.post.deleteMany({ where: { id: { in: [full.id, linked.id, polled.id, pdf.id, untitled.id] } } });
  // Every approval so far stores this fingerprint. If it ever changes, each approved post goes back to waiting.
  check("the fingerprint of a known post stays the same", hashPostContent({
    clientId: "c1", body: "Text", firstComment: null, title: "Title", youtubePrivacy: "unlisted", youtubeTags: ["b", "a"],
    youtubeCategoryId: null, publishOptions: { youtube: { madeForKids: true, defaultLanguage: "en" } }, link: null, poll: null,
    media: [{ type: "VIDEO", url: "https://m.test/v.mp4", storageKey: "v.mp4", title: null, role: "CONTENT", altText: null, userTags: null }],
    targets: [{ accountId: "a1", bodyOverride: null }, { accountId: "a2", bodyOverride: "Other text" }],
  }) === "487a4ed7f4fe883bd202222f32910f2d41e2f0807fdda9f82540aa79cc304a0e");

  // ---- Files swapped behind the same address ----
  console.log("Files");
  const refused = /file in this post was replaced/;
  const withVideo = async () => {
    const storageKey = `posts/${randomUUID()}.mp4`;
    written.set(storageKey, Date.now() - 60_000);
    const post = await scheduled(otherClient.id, 15);
    await prisma.mediaAsset.create({ data: { postId: post.id, type: "VIDEO", url: `https://disk.test/${storageKey}`, storageKey } });
    return { id: post.id, storageKey, swap: (at = Date.now() + 5_000) => void written.set(storageKey, at) };
  };
  const now = (id: string) => prisma.post.findUniqueOrThrow({ where: { id } });
  const isHeld = async (id: string) => (await postsHeldForApproval([id])).has(id);
  const kept = await withVideo();
  check("a file's size is read from storage",
    (await measureMedia([{ url: `https://disk.test/${kept.storageKey}`, sizeBytes: 1 }]))?.[0].sizeBytes === 5);
  await decideInApp(user, kept.id, "APPROVED");
  check("an untouched file is approved and publishes", (await now(kept.id)).approval === "APPROVED" && !(await isHeld(kept.id)));
  kept.swap();
  check("a file replaced after the approval holds the post", (await isHeld(kept.id)) && (await now(kept.id)).approval === "PENDING");
  await rejects("…and it can't be approved again as it is", () => decideInApp(user, kept.id, "APPROVED"), refused);
  const viaLink = await createApprovalLink(user, kept.id, "approver@client.test");
  const linkToken = viaLink.link.split("/approve/")[1];
  const page2 = await loadReview(linkToken);
  const linkRow = await prisma.approvalLink.findFirstOrThrow({ where: { postId: kept.id } });
  await rejects("…nor through a link", () => decideOnLink({
    token: linkToken, decision: "APPROVED", trust: signTrust(linkRow, "email-link"),
    expectedHash: page2.state === "open" ? page2.hash : "",
  }), refused);
  const bulk = await approveMany(user, [{ ...(await item(kept.id)), sentTo: ["approver@client.test"] }]);
  check("…nor with Approve all", bulk.approved.length === 0 && bulk.skipped.join() === kept.id, bulk);
  await decideInApp(user, kept.id, "CHANGES_REQUESTED");
  check("changes can still be asked for", (await now(kept.id)).approval === "CHANGES_REQUESTED");
  // Saving the post in Cue makes its file rows again, as someone who has checked the file.
  await prisma.mediaAsset.updateMany({ where: { postId: kept.id }, data: { createdAt: new Date(Date.now() + 10_000) } });
  await decideInApp(user, kept.id, "APPROVED");
  check("once the post is checked and saved, it can be approved", (await now(kept.id)).approval === "APPROVED");
  // The publisher itself. No network is reached: fetch throws in this test.
  const runNow = async (id: string, status: "SCHEDULED" | "PUBLISHING" = "SCHEDULED") => {
    await prisma.post.update({ where: { id }, data: { status, scheduledAt: new Date(Date.now() - 60_000) } });
    await publishDueTargets(new Date(), { postId: id, firstComments: false });
    return prisma.post.findUniqueOrThrow({ where: { id }, include: { targets: true } });
  };
  for (const status of ["SCHEDULED", "PUBLISHING"] as const) {
    const due = await withVideo();
    await decideInApp(user, due.id, "APPROVED");
    due.swap();
    const after = await runNow(due.id, status);
    check(`a due ${status} post that is held can be approved again`,
      after.status === "SCHEDULED" && after.approval === "PENDING" && after.targets.every((t) => t.status === "SCHEDULED" && t.attempts === 0), after);
    await prisma.post.delete({ where: { id: due.id } });
  }
  const failedPost = await withVideo();
  await decideInApp(user, failedPost.id, "APPROVED");
  await prisma.post.update({ where: { id: failedPost.id }, data: { status: "FAILED", targets: { updateMany: { where: {}, data: { status: "FAILED", attempts: 3, error: "Down" } } } } });
  failedPost.swap();
  await rejects("Retry on a failed post whose file was replaced is refused", () => publishPostNow(failedPost.id), /awaiting approval/);
  const reopened = await prisma.post.findUniqueOrThrow({ where: { id: failedPost.id }, include: { targets: true } });
  check("…and it can be approved again, with new tries", reopened.status === "SCHEDULED" && reopened.approval === "PENDING" &&
    reopened.targets.every((t) => t.status === "SCHEDULED" && t.attempts === 0 && t.error === null), reopened);
  await prisma.post.delete({ where: { id: failedPost.id } });
  const recalled = await withVideo();
  await decideInApp(user, recalled.id, "APPROVED");
  diskDelay = 600;
  const sweep = runNow(recalled.id);
  await new Promise((later) => setTimeout(later, 250));
  await decideInApp(user, recalled.id, "CHANGES_REQUESTED");
  const stopped = await sweep;
  diskDelay = 0;
  check("changes asked for while a run is under way stop the post", stopped.approval === "CHANGES_REQUESTED" && stopped.status === "SCHEDULED" &&
    stopped.targets[0].status === "SCHEDULED" && stopped.targets[0].attempts === 0, stopped);
  await prisma.post.delete({ where: { id: recalled.id } });
  // Two runs on one post, while its file is replaced.
  const reread = async (id: string) => prisma.post.findUniqueOrThrow({ where: { id }, include: { targets: true } });
  const during = async (id: string, meanwhile: () => Promise<unknown>) => {
    diskDelay = 600;
    const checking = postsHeldForApproval([id]);
    await new Promise((later) => setTimeout(later, 250));
    await meanwhile();
    await checking;
    diskDelay = 0;
  };
  for (const how of ["sent", "being sent", "failing"] as const) {
    const busy = await withVideo();
    await decideInApp(user, busy.id, "APPROVED");
    await prisma.post.update({ where: { id: busy.id }, data: { status: "PUBLISHING", targets: { updateMany: { where: {}, data: { attempts: 1 } } } } });
    busy.swap();
    await during(busy.id, () => prisma.postTarget.updateMany({
      where: { postId: busy.id }, data: { attempts: 2, status: how === "sent" ? "PUBLISHED" : "PROCESSING" },
    }));
    const target = (await reread(busy.id)).targets[0];
    check(`an account another run has ${how === "sent" ? "sent" : "started on"} isn't put back in line (${how})`,
      target.status === (how === "sent" ? "PUBLISHED" : "PROCESSING") && target.attempts === 2, target);
    if (how !== "sent") await prisma.postTarget.update({ where: { id: target.id }, data: { status: how === "failing" ? "SCHEDULED" : "PUBLISHED" } });
    await rollUpPostStatus(busy.id);
    const settled = await reread(busy.id);
    check(how === "failing" ? "…and if that try fails, the post can be approved again" : "…and the post ends as published",
      settled.approval === "PENDING" && settled.status === (how === "failing" ? "SCHEDULED" : "PUBLISHED"), settled);
    await prisma.post.delete({ where: { id: busy.id } });
  }
  const resaving = await withVideo();
  await decideInApp(user, resaving.id, "APPROVED");
  resaving.swap();
  await during(resaving.id, () => prisma.post.update({ where: { id: resaving.id }, data: { firstComment: "Saved meanwhile" } }));
  check("a post that changed during the check is left for the next run", (await now(resaving.id)).approval === "APPROVED" &&
    (await isHeld(resaving.id)) && (await now(resaving.id)).approval === "PENDING");
  await prisma.post.delete({ where: { id: resaving.id } });
  const withdrawn = await withVideo();
  await decideInApp(user, withdrawn.id, "APPROVED");
  diskDelay = 600;
  const pressed = publishPostNow(withdrawn.id).then(() => "sent", (e: Error) => e.message);
  await new Promise((later) => setTimeout(later, 250));
  await decideInApp(user, withdrawn.id, "CHANGES_REQUESTED");
  const answer = await pressed;
  diskDelay = 0;
  const unmoved = await reread(withdrawn.id);
  check("Post now stops if the approval is taken back at that moment", /awaiting approval/.test(answer) &&
    unmoved.status === "SCHEDULED" && unmoved.approval === "CHANGES_REQUESTED" && unmoved.targets[0].attempts === 0, { answer, unmoved });
  await prisma.post.delete({ where: { id: withdrawn.id } });
  const direct = await withVideo();
  await decideInApp(user, direct.id, "APPROVED");
  await prisma.post.update({ where: { id: direct.id }, data: { requiresApproval: false } });
  direct.swap();
  check("a direct post that someone approved is held too", (await isHeld(direct.id)) && (await now(direct.id)).approval === "PENDING");
  await prisma.post.update({ where: { id: direct.id }, data: { approval: "APPROVED" } });
  check("a direct post nobody was asked about isn't", !(await isHeld(direct.id)) && (await now(direct.id)).approval === "APPROVED");
  await prisma.post.delete({ where: { id: direct.id } });
  const raced = await withVideo();
  diskDelay = 600;
  const racing = decideInApp(user, raced.id, "APPROVED").then(() => "approved", (e: Error) => e.message);
  await new Promise((later) => setTimeout(later, 200));
  await prisma.post.update({ where: { id: raced.id }, data: { body: "Saved during the approval" } });
  const outcome = await racing;
  diskDelay = 0;
  check("an edit saved during the approval isn't approved", /changed while/.test(outcome) && (await now(raced.id)).approval === "PENDING", outcome);
  check("…and no approval is recorded", (await prisma.approvalEvent.count({ where: { postId: raced.id } })) === 0);
  await prisma.post.update({ where: { id: raced.id }, data: { status: "PUBLISHED" } });
  await rejects("a post that has gone out can't be decided on", () => decideInApp(user, raced.id, "CHANGES_REQUESTED"), /changed while/);
  await prisma.post.delete({ where: { id: raced.id } });
  const resaved = await withVideo();
  await decideInApp(user, resaved.id, "APPROVED");
  resaved.swap((await now(resaved.id)).approvedAt!.getTime());
  await prisma.mediaAsset.updateMany({ where: { postId: resaved.id }, data: { createdAt: new Date(Date.now() + 10_000) } });
  check("a save doesn't carry the old approval over to a replaced file", await isHeld(resaved.id));
  const gone = await withVideo();
  written.delete(gone.storageKey);
  await decideInApp(user, gone.id, "APPROVED");
  check("a missing file isn't mistaken for a replaced one", !(await isHeld(gone.id)));
  const offline = await withVideo();
  await new Promise((closed) => { disk.close(closed); disk.closeAllConnections(); });
  await decideInApp(user, offline.id, "APPROVED");
  check("storage that doesn't answer doesn't stop an approval", (await now(offline.id)).approval === "APPROVED");
  const from = Date.now();
  check("…but the publisher can't vouch for the files, and says so in time",
    (await postsHeldForApproval([offline.id])).get(offline.id) === "storage" && Date.now() - from < 12_000, Date.now() - from);
  const unread = await runNow(offline.id);
  check("…so nothing goes out, the approval stays, and it's tried again",
    unread.approval === "APPROVED" && unread.approvedHash !== null && unread.targets[0].status === "SCHEDULED" &&
    unread.targets[0].attempts === 1 && /couldn't read this post's files/.test(unread.targets[0].error ?? ""), unread);
  await prisma.post.deleteMany({ where: { id: { in: [kept.id, resaved.id, gone.id, offline.id] } } });

  // ---- The ordinary case still works: due posts go out, once, to each account ----
  console.log("Going out");
  const thirdLi = await page(otherClient.id, "LINKEDIN", "Third Inc");
  const noNetwork = globalThis.fetch;
  const sent: string[] = [];
  let thirdIsDown = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { author } = JSON.parse(String(init?.body ?? "{}")) as { author?: string };
    if (!String(input).startsWith("https://api.linkedin.com/rest/posts") || !author) return noNetwork(input, init);
    if (thirdIsDown && author === thirdLi.externalId) return new Response("down", { status: 503 });
    sent.push(author);
    return new Response(null, { status: 201, headers: { "x-restli-id": `urn:li:share:${sent.length}` } });
  }) as typeof fetch;
  const forTwo = async (data: object) => {
    const post = await scheduled(otherClient.id, 5);
    return prisma.post.update({
      where: { id: post.id },
      data: { ...data, targets: { create: { accountId: thirdLi.id, platform: "LINKEDIN" } } },
    });
  };
  const plain = await runNow((await forTwo({ requiresApproval: false, approval: "APPROVED" })).id);
  check("a post nobody had to approve goes out to both accounts in one run",
    plain.status === "PUBLISHED" && plain.targets.every((t) => t.status === "PUBLISHED") && sent.length === 2, { plain, sent });
  const two = await forTwo({});
  await decideInApp(user, two.id, "APPROVED");
  thirdIsDown = true;
  sent.length = 0;
  const half = await runNow(two.id);
  check("an approved post goes out, and an account that is down is tried again",
    half.status === "PUBLISHING" && half.targets.map((t) => t.status).sort().join() === "PUBLISHED,SCHEDULED" && sent.length === 1, { half, sent });
  thirdIsDown = false;
  await publishDueTargets(new Date(), { postId: two.id, firstComments: false });
  await publishDueTargets(new Date(), { postId: two.id, firstComments: false });
  const whole = await prisma.post.findUniqueOrThrow({ where: { id: two.id }, include: { targets: true } });
  check("…then it's complete, with nothing sent twice",
    whole.status === "PUBLISHED" && whole.approval === "APPROVED" && whole.targets.every((t) => t.status === "PUBLISHED") && sent.length === 2, { whole, sent });
  sent.length = 0;
  const popular = await forTwo({});
  await decideInApp(user, popular.id, "APPROVED");
  await prisma.post.update({ where: { id: popular.id }, data: { scheduledAt: new Date(Date.now() - 60_000) } });
  await Promise.all(Array.from({ length: 6 }, () => publishDueTargets(new Date(), { postId: popular.id, firstComments: false })));
  const once = await prisma.post.findUniqueOrThrow({ where: { id: popular.id }, include: { targets: true } });
  check("six runs at the same moment send it once to each account", sent.length === 2 && new Set(sent).size === 2 &&
    once.status === "PUBLISHED" && once.approval === "APPROVED", { sent, once });
  sent.length = 0;
  const halfway = await forTwo({ requiresApproval: false, approval: "APPROVED" });
  await prisma.post.update({ where: { id: halfway.id }, data: { scheduledAt: new Date(Date.now() - 60_000) } });
  for (const status of ["PROCESSING", "PUBLISHED"] as const) {
    await prisma.postTarget.updateMany({ where: { postId: halfway.id, accountId: thirdLi.id }, data: { status } });
    await rejects(`once one account is ${status}, the post can't be sent back for approval`,
      () => decideInApp(user, halfway.id, "PENDING"), /changed while/);
    await rejects("…or shared for approval", () => createApprovalLink(user, halfway.id, "client@brand.test"), /being published right now/);
  }
  check("…and nothing about it changes", (await now(halfway.id)).approval === "APPROVED" &&
    (await prisma.approvalLink.count({ where: { postId: halfway.id } })) === 0);
  await publishDueTargets(new Date(), { postId: halfway.id, firstComments: false });
  check("…so the other account still gets it", sent.length === 1 && (await now(halfway.id)).status === "PUBLISHED", sent);
  sent.length = 0;
  const soon = await forTwo({ requiresApproval: false, approval: "APPROVED" });
  await publishDueTargets(new Date(), { postId: soon.id, firstComments: false });
  await publishPostNow(soon.id);
  check("a post that isn't due waits, until Post now", sent.length === 2 && (await now(soon.id)).status === "PUBLISHED", sent);
  globalThis.fetch = noNetwork;
  await prisma.post.deleteMany({ where: { id: { in: [plain.id, two.id, popular.id, halfway.id, soon.id] } } });

  // ---- An admin ends someone's exemption: what they have waiting needs approval too ----
  console.log("Exemption ended");
  const maker = await prisma.user.create({ data: { email: `maker-${run}@test.local`, workspaceId: ws.id, role: "ADMIN" } });
  const waiting = (data: object, account = secondYt) => prisma.post.create({
    data: {
      clientId: otherClient.id, authorId: maker.id, body: "Made while exempt", status: "SCHEDULED",
      scheduledAt: new Date(Date.now() + 86_400_000), createdVia: "api",
      targets: { create: { accountId: account.id, platform: account.platform } }, ...data,
    },
  });
  const caught = await Promise.all([
    waiting({}), waiting({ createdVia: "connector" }), waiting({ status: "DRAFT" }),
    waiting({ createdVia: "app", idempotencyKey: `old-${run}` }), // made by the API before createdVia existed
  ]);
  const spared = await Promise.all([
    waiting({ createdVia: "app" }), waiting({}, secondLi), waiting({ status: "PUBLISHED" }), waiting({ approvedHash: "a".repeat(64) }),
    waiting({ approval: "CHANGES_REQUESTED" }), waiting({ authorId: user.id }),
    waiting({ targets: { create: { accountId: secondYt.id, platform: "YOUTUBE", status: "PROCESSING" } } }),
  ]);
  check("posts the API or the connector made are sent for approval", (await holdExemptedPosts(maker.id)) === caught.length);
  const states = await Promise.all([...caught, ...spared].map(({ id }) => now(id)));
  check("…held until someone approves them",
    states.slice(0, caught.length).every((p) => p.approval === "PENDING" && p.requiresApproval), states.map((p) => p.approval));
  check("…and nothing else changes", states.slice(caught.length).every((p, i) => p.approval === spared[i].approval && !p.requiresApproval));
  check("…once", (await holdExemptedPosts(maker.id)) === 0);
  for (const data of [{}, { createdVia: "app", idempotencyKey: `late-${run}` }]) {
    const slipped = await waiting(data);
    const after = await runNow(slipped.id, "PUBLISHING");
    check("the publisher holds one that nobody approved, however it got there",
      after.approval === "PENDING" && after.status === "SCHEDULED" && after.targets[0].attempts === 0, after);
    await prisma.post.delete({ where: { id: slipped.id } });
  }
  await prisma.user.update({ where: { id: maker.id }, data: { youtubeRuleExempt: true } });
  const allowed = await waiting({});
  check("…but not an exempt person's", !(await isHeld(allowed.id)));
  await prisma.post.delete({ where: { id: allowed.id } });
  await prisma.post.deleteMany({ where: { id: { in: states.map((p) => p.id) } } });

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
