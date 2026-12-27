/*
 * The server's log: the lines src/lib/log.ts writes, what
 * src/instrumentation.ts makes of everything else that gets printed, and the
 * jobs that say why they failed. Needs no database: npx tsx scripts/e2e-logs.ts
 * What a production build prints is checked by scripts/test/browser.py.
 */
import { readdirSync, readFileSync } from "fs";
import { NextRequest } from "next/server";
import { onRequestError, register } from "@/instrumentation";
import { log, redact, serializeError } from "@/lib/log";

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

const METHODS = ["log", "info", "warn", "error"] as const;
const { log: print, info, warn, error } = console;

/** Everything `fn` prints, and with which method of console. */
async function printed(fn: () => unknown, env = "production") {
  const lines: { to: string; text: string }[] = [];
  const before = process.env.NODE_ENV;
  Object.assign(process.env, { NODE_ENV: env });
  for (const to of METHODS) console[to] = (...args: unknown[]) => void lines.push({ to, text: args.join(" ") });
  try {
    await fn();
  } finally {
    Object.assign(console, { log: print, info, warn, error });
    Object.assign(process.env, { NODE_ENV: before });
  }
  return lines;
}

type Line = Record<string, unknown> & { message: string; err: Record<string, unknown> };
/** The one line `fn` logs in production, read back. */
async function logged(fn: () => unknown): Promise<Line> {
  const lines = await printed(fn);
  if (lines.length !== 1) throw new Error(`${lines.length} lines instead of one`);
  return JSON.parse(lines[0].text);
}

async function main() {
  console.log("a line");
  const [line] = await printed(() => log.error("publish", "target failed", { targetId: "t1", attempt: 2 }));
  check("in production a line is one JSON object: time, level, scope and message, then the fields", /^\{"time":"\d{4}-\d\d-\d\dT[\d:.]+Z","level":"error","scope":"publish","message":"target failed","targetId":"t1","attempt":2\}$/.test(line.text), line.text);
  const levels = await printed(() => (log.info("a", "b"), log.warn("a", "b"), log.error("a", "b")));
  check("each level goes where console puts it", levels.map((l) => `${l.to} ${JSON.parse(l.text).level}`).join() === "info info,warn warn,error error", levels);
  const [broken] = await printed(() => log.info("a", "one\ntwo", { note: 'three\r\n"four"' }));
  check("a line break in a text doesn't break the line", !/[\r\n]/.test(broken.text) && JSON.parse(broken.text).message === "one\ntwo", broken.text);
  const bold = await logged(() => log.info("publish", "done", { time: "never", level: "error", scope: "x", message: "y" }));
  check("a field can't take the place of the time, level, scope or message", bold.time !== "never" && bold.level === "info" && bold.scope === "publish" && bold.message === "done", bold);
  const [text] = await printed(() => log.error("publish", "target failed", { targetId: "t1", err: Object.assign(new Error("no"), { code: 190 }) }), "development");
  check("outside production it is text, with the stack below it", text.text.startsWith('[publish] target failed targetId=t1 err={"name":"Error","message":"no","code":190}\nError: no\n    at '), text.text);

  console.log("\nerrors");
  const sdkError = Object.assign(new Error("Access denied"), {
    ...{ name: "AccessDenied", code: "E1", status: 403, subcode: 7, retryable: false, digest: "123" },
    $metadata: { httpStatusCode: 403, requestId: "r1", cfId: "edge" },
    ...{ headers: { cookie: "session" }, request: { body: "private" }, config: { credentials: "private" } },
  });
  const { err } = await logged(() => log.error("storage", "upload failed", { err: sdkError }));
  check("of an error these are logged, and nothing else it carries", Object.keys(err).join() === "name,message,code,status,subcode,retryable,digest,httpStatusCode,requestId,stack", err);
  check("with the values they had", err.name === "AccessDenied" && err.message === "Access denied" && err.code === "E1" && err.status === 403 && err.requestId === "r1" && String(err.stack).includes("e2e-logs.ts"), err);
  const chain = [1, 2, 3, 4, 5].reduce<Error | undefined>((cause, n) => new Error(`${n}`, { cause }), undefined);
  const depth = JSON.stringify(serializeError(chain)).match(/"message":"\d"/g);
  check("what caused it is logged too, three deep", depth?.join() === '"message":"5","message":"4","message":"3","message":"2"', depth);
  const nobody = new AggregateError([new Error("connect ECONNREFUSED ::1:5432"), new Error("connect ETIMEDOUT 127.0.0.1:5432"), { key: "private" }], "");
  const reasons = (await logged(() => log.error("a", "b", { err: new Error("fetch failed", { cause: nobody }) }))).err.cause as Line;
  check("one that stands for several says each one's reason", JSON.stringify(reasons.errors) === '["connect ECONNREFUSED ::1:5432","connect ETIMEDOUT 127.0.0.1:5432","object"]', reasons);
  const thrown: unknown[] = [];
  for (const err of ["text", 7, null]) thrown.push((await logged(() => log.error("a", "b", { err }))).err.message);
  check("something thrown that isn't an error is its message", thrown.join() === "text,7,null", thrown);
  const several = await logged(() => log.warn("a", "b", { first: new Error("one"), list: [new Error("two")] }));
  check("an error is logged as one under any name, and in a list", (several.first as Line).message === "one" && (several.list as Line[])[0].message === "two", several);
  const nameless = readdirSync("src", { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file))
    .flatMap((file) => {
      const source = readFileSync(`src/${file}`, "utf8");
      return [...source.matchAll(/class (\w+) extends \w*Error\b/g)].map((m) => m[1]).filter((name) => !source.includes(`name = "${name}"`));
    });
  check("every kind of error in Cue says its own name, which the build would shorten", !nameless.length, nameless);

  console.log("\nsecrets");
  const key = "a1B2".repeat(10);
  const short = "Zk3x-9_y";
  // What it is, a text with it, the part that has to go, and what is left.
  const secrets: [string, string, string, string][] = [
    ["a token in an address", `https://graph.example/me?access_token=${key}&fields=id`, key, "https://graph.example/me?access_token=[redacted]&fields=id"],
    ["a sign-in code and its state", `/api/oauth/youtube/callback?code=4/${short}&state=${short}.x&scope=y`, short, "/api/oauth/youtube/callback?code=[redacted]&state=[redacted]&scope=y"],
    ["the signature of a media link", `/a.mp4?X-Amz-Credential=${short}&X-Amz-Expires=60&X-Amz-Signature=${short}`, short, "/a.mp4?X-Amz-Credential=[redacted]&X-Amz-Expires=60&X-Amz-Signature=[redacted]"],
    ["a token in JSON", `{"access_token": "${short}","refreshToken":"${short}","expires_in":60}`, short, '{"access_token":"[redacted]","refreshToken":"[redacted]","expires_in":60}'],
    ["a key in a header", `authorization: Bearer ${key}, Basic ${key}==`, key, "authorization: Bearer [redacted], Basic [redacted]"],
    ["a password in an address", `postgresql://cue:${short}@127.0.0.1:5432/cue`, short, "postgresql://[redacted]@127.0.0.1:5432/cue"],
    ["the token of an approval, invite or unsubscribe link", `/approve/${short} /approve/e/${short}?a=1 /invite/${short} /api/mailer/unsubscribe/${short}`, short, "/approve/[redacted] /approve/e/[redacted]?a=1 /invite/[redacted] /api/mailer/unsubscribe/[redacted]"],
    ["a key of Cue", `cue_${key} cuo_at_${key} cuo_rt_${key} cuo_c_${key}`, key, "[redacted] [redacted] [redacted] [redacted]"],
    ["a token of Meta", `Malformed access token EAA${key}, IGQ${key}`, key, "Malformed access token [redacted], [redacted]"],
    ["a token of Google", `ya29.${key} and 1//${key}`, key, "[redacted] and [redacted]"],
    ["a token of LinkedIn", `the token AQ${"x-Y_9".repeat(60)} expired`, "x-Y_9", "the token [redacted] expired"],
    ["a key of Resend or Anthropic", `re_${key} and sk-ant-${key}`, key, "[redacted] and [redacted]"],
    ["a signed token", `eyJ${short}.${short}.${short}`, short, "[redacted]"],
    ["an email address", "Key (email)=(sam.lee+x@northwind.example) already exists", "sam", "Key (email)=(s***@northwind.example) already exists"],
  ];
  for (const [what, secret, part, left] of secrets) {
    const [everywhere] = await printed(() => log.error("a", secret, { note: secret, deep: { list: [secret] }, err: new Error(secret, { cause: new Error(secret) }) }));
    check(`${what} is taken out, wherever it is`, !everywhere.text.includes(part) && redact(secret) === left, { left: redact(secret), line: everywhere.text });
  }
  const harmless = [
    '{"error":{"code":"BAD_REQUEST_ERROR","state":"failed","token":null}}',
    "the Basic plan, IGNORED, cue_client, re_run, /approve and approve/e, 10:20:30, user@host",
    "at x (/srv/cue/node_modules/.pnpm/next@16.4.6_@babel+core@7.28.5_react@19.2.4/node_modules/next/dist/server/base-server.js:1:2)",
    "urn:li:share:7212345678901234567 of cmy526ojn000eun889wfwu5ma, 5f0c7a52-8a55-4b0e-9d5c-0d1f1f2a3b4c",
  ];
  check("what only looks like a secret stays", harmless.every((t) => redact(t) === t), harmless.map(redact));
  const named = await logged(() => log.info("a", "b", { accessToken: short, apiKey: short, api_key: short, password: short, cookies: [short], Authorization: { value: short }, tokens: 5, hasPassword: true, secret: null }));
  check("a field named like a secret is taken out, unless it is a number, a yes or no, or empty", !JSON.stringify(named).includes(short) && named.tokens === 5 && named.hasPassword === true && named.secret === null, named);
  const long = await logged(() => log.info("a", `${"m ".repeat(990)}EAA${key}`, { note: `${"n ".repeat(490)}EAA${key}` }));
  check("a secret is gone before a long text is cut", !/EAA/.test(JSON.stringify(long)), long);

  console.log("\nlong and odd values");
  const cut = await logged(() => log.error("a", "m ".repeat(9_000), { note: "n ".repeat(9_000), err: new Error("e ".repeat(9_000)) }));
  const lengths = [cut.message, cut.note, cut.err.message, cut.err.stack].map((value) => String(value).replace(/\.\.\. \(\d+ characters\)$/, "").length);
  check("a message is cut at 2,000 characters, a stack at 8,000 and any other text at 1,000", lengths.join() === "2000,1000,2000,8000" && cut.message.endsWith("... (18000 characters)"), lengths);
  const nasty = ["a", "eyJ-", "eyJa.", "a@", "a.", "://a:", "code=", '"token":"', '"token" ', "Bearer ", "/approve/", "1//", "EAA", "a.b+c-", "X-Amz-"].map((part) => part.repeat(1_000_000 / part.length));
  const took = nasty.map((value) => {
    const startedAt = performance.now();
    redact(value);
    return Math.round(performance.now() - startedAt);
  });
  check("a text of a million characters is cleaned within a second, whatever is in it", Math.max(...took) < 1_000, took);
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const unreadable = {
    get value() {
      throw new Error("can't be read");
    },
  };
  for (const [what, value] of Object.entries({ "a value that holds itself": circular, "a value that can't be read": unreadable })) {
    const { scope, message, problem } = await logged(() => log.error("publish", "target failed", { value }));
    check(`${what} costs the fields, not the line`, scope === "publish" && message === "target failed" && problem, { scope, message, problem });
  }
  check("a number too large for JSON is written as text", (await logged(() => log.info("a", "b", { size: BigInt(2) ** BigInt(70) }))).size === "1180591620717411303424");

  console.log("\nscheduled jobs and the health check");
  // A database that is away: whatever is asked of it fails, apart from what is put in `tables`.
  const away: object = new Proxy(() => {}, { get: () => away, apply: () => Promise.reject(new Error("no database")) });
  const tables: Record<string, unknown> = {};
  Object.assign(globalThis, { prisma: new Proxy(tables, { get: (_, name) => tables[String(name)] ?? away }) });
  Object.assign(process.env, { CRON_SECRET: "cron", NEXT_PUBLIC_REPLY_DESK: "1" });
  const run = async (job: string): Promise<Line | undefined> => {
    const { POST } = await import(`@/app/api/cron/${job}/route`);
    const lines = await printed(() => POST(new NextRequest("http://localhost", { method: "POST", headers: { authorization: "Bearer cron" } })));
    return lines.map((l) => JSON.parse(l.text)).find((l) => l.scope === "cron" && l.job === job);
  };
  for (const job of ["automations", "mailer", "media-retention", "publish", "reply-desk"]) {
    const line = await run(job);
    check(`${job} says in the log that it failed, and why`, line?.message === "job failed" && line.err?.message === "no database", line);
  }
  Object.assign(tables, { client: { count: async () => 1 }, socialAccount: { findMany: async () => [{ id: "a1", refreshToken: "unreadable" }] } });
  const refresh = await run("keepalive");
  check("keepalive says which account's token it couldn't refresh, and why", refresh?.message === "token refresh failed" && refresh.accountId === "a1" && refresh.err?.message, refresh);
  const { GET } = await import("@/app/api/health/route");
  const health = await logged(GET);
  check("the health check says why the answer is no", health.scope === "health" && health.err.message === "no database", health);

  console.log("\nwhat else gets printed");
  Object.assign(process.env, { NEXT_RUNTIME: "nodejs" });
  const others = await printed(async () => {
    await register();
    console.error("\x1b[31m\x1b[1m⨯\x1b[22m\x1b[39m", Object.assign(new TypeError("no such post"), { digest: "123" }));
    console.log("prisma:error", "\nInvalid `prisma.user.create()` invocation:\n\nsam@northwind.example is taken");
    console.warn("%s took %d ms", "it", 5, { limit: 1 });
    console.log("");
    log.info("publish", "done");
    const unreadable = new Error("x");
    Object.defineProperty(unreadable, "message", { get: () => circular.missing!.toString() });
    console.error(unreadable);
  });
  const [fromNext, fromPrisma, warning, own, unwritable] = others.map((l) => JSON.parse(l.text) as Line);
  check("an error Next prints is a line, without its colours and sign", others[0].to === "error" && fromNext.scope === "console" && fromNext.message === "no such post" && fromNext.err.name === "TypeError" && fromNext.err.digest === "123", fromNext);
  check("so is what Prisma prints, and what a package prints with a pattern", fromPrisma.message.startsWith("prisma:error \nInvalid") && fromPrisma.message.endsWith("s***@northwind.example is taken") && warning.level === "warn" && warning.message === "it took 5 ms { limit: 1 }", { fromPrisma, warning });
  check("Prisma's errors are errors, though it prints them like anything else", others[1].to === "error" && fromPrisma.level === "error", others[1]);
  check("an empty line is left out, and Cue's own stay as they are", others.length === 5 && own.scope === "publish" && own.message === "done", others);
  check("something that can't be written is said, and never thrown at whoever printed it", unwritable.level === "error" && unwritable.message.endsWith("can't be written"), unwritable);
  const plain = await printed(async () => {
    await register();
    console.log("as before", 1);
  }, "development");
  check("outside production nothing changes", plain.length === 1 && plain[0].text === "as before 1", plain);

  /** What Next does with an error nobody caught: it prints it, then calls onRequestError. */
  const uncaught = (err: Error) => printed(async () => {
    await register();
    console.error("⨯", err);
    await onRequestError(
      err,
      { method: "GET", path: `/invite/${short}?next=${short}`, headers: { cookie: `session=${short}`, authorization: `Bearer ${short}`, "x-forwarded-for": "203.0.113.7" } },
      { routerKind: "App Router", routePath: "/invite/[token]", routeType: "render", renderSource: "react-server-components", revalidateReason: undefined },
    );
  });
  const unhandled = JSON.parse((await uncaught(new Error("no such post")))[1].text) as Line;
  check("an error nobody caught is logged with its page and address, without the token, the query and the headers", unhandled.method === "GET" && unhandled.path === "/invite/[redacted]" && unhandled.routeType === "render" && unhandled.err.message === "no such post" && !/session|Bearer|Zk3x|203\.0/.test(JSON.stringify(unhandled)), unhandled);

  const { ApiError } = await import("@/lib/api");
  const refused = await uncaught(new ApiError(401, "Sign in to continue."));
  check("somebody who isn't signed in is one line and no error", refused.length === 1 && refused[0].to === "info" && /"message":"refused","method":"GET","path":"\/invite\/\[redacted\]","status":401,"answer":"Sign in to continue\."\}$/.test(refused[0].text), refused);
  const outage = await uncaught(new ApiError(503, "Cue can't check your sign-in."));
  check("when nobody can be signed in, that is an error", outage.map((l) => l.to).join() === "error,error", outage);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
