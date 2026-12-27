/*
 * Checks Cue in a real browser: the public pages, signing in, every page of
 * the app and the admin panel, and writing and publishing a post.
 *
 *   pnpm test:browser               build Cue, then check it
 *   pnpm test:browser --no-build    check the build of the last run again
 *   pnpm test:browser -- compose    only the checks with this in their name
 *   pnpm test:browser --serve       no checks: leaves the demo site open, to look around in
 *
 * The app is built and served as in production. In front of it, where Caddy
 * sits on the server, a small proxy sends /auth/v1 to a stand-in for the
 * sign-in server. Nothing real can be reached (see test/harness.mjs).
 *
 * Needs a local Postgres (CUE_TEST_PG, as for `pnpm test`) and Python with
 * Playwright: pip install playwright && playwright install chromium
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { NO_NETWORK, baseEnv, fail, freePort, judge, keepProjectFiles, openDatabases, out, report, root, run, runScript, waitFor } from "./test/harness.mjs";
import { SIGN_IN_CODE, createFakeAuth } from "./test/fake-auth.mjs";

const args = process.argv.slice(2).filter((a) => a !== "--");
const build = !args.includes("--no-build");
const serve = args.includes("--serve");
const only = args.filter((a) => !a.startsWith("--"));

// Fixed, because it is written into the build (NEXT_PUBLIC_SUPABASE_URL).
const PORT = Number(process.env.CUE_TEST_WEB_PORT ?? 3489);
const ORIGIN = `http://localhost:${PORT}`;
const DIST = ".next-parity-browser";
const next = path.join(root, "node_modules/next/dist/bin/next");
const preload = (file) => `--import=${file}`;
if (!build && !fs.existsSync(path.join(root, DIST, "BUILD_ID"))) fail("There is no build to check yet. Leave out --no-build.");

// The front door comes first: it tells at once if the port is taken.
const auth = createFakeAuth(ORIGIN);
let appPort;
const door = http.createServer((req, res) => {
  if (req.url.startsWith("/auth/v1/")) {
    auth(req, res).catch((e) => res.writeHead(500).end(String(e)));
    return;
  }
  // The headers Caddy adds.
  const headers = { ...req.headers, "x-forwarded-for": "127.0.0.1", "x-forwarded-host": req.headers.host, "x-forwarded-proto": "http" };
  const upstream = http.request({ host: "127.0.0.1", port: appPort, method: req.method, path: req.url, headers }, (answer) => {
    res.writeHead(answer.statusCode, answer.headers);
    answer.pipe(res);
  });
  upstream.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
});
// Playwright's own requests fail ("socket hang up") when they take a connection that is just being closed for being idle.
door.keepAliveTimeout = 0;
await new Promise((resolve, reject) => door.once("error", reject).listen(PORT, "127.0.0.1", resolve)).catch((e) =>
  fail(`Port ${PORT} is taken (${e.code}). Set CUE_TEST_WEB_PORT.`),
);

const startedAt = Date.now();
const databases = await openDatabases();
const database = await databases.fresh("browser");
keepProjectFiles();

const env = {
  ...baseEnv(),
  NODE_ENV: "production",
  DATABASE_URL: database,
  DIRECT_URL: database,
  CUE_NEXT_DIST_DIR: DIST,
  APP_URL: ORIGIN,
  NEXT_PUBLIC_APP_URL: ORIGIN,
  NEXT_PUBLIC_SUPABASE_URL: ORIGIN,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "test",
  NEXT_PUBLIC_IG_AUTOMATIONS: "1",
  NEXT_PUBLIC_REPLY_DESK: "1",
  META_APP_ID: "test-app",
  META_APP_SECRET: "test-secret",
  LINKEDIN_CLIENT_ID: "test-app",
  LINKEDIN_PAGES_CLIENT_ID: "test-app",
  LINKEDIN_PAGES_CLIENT_SECRET: "test-secret",
  GOOGLE_CLIENT_ID: "test-app",
  CRON_SECRET: "test-cron",
  // The demo workspace's owner also sees the admin panel, and so does the one
  // whose sign-in server goes down.
  PLATFORM_ADMIN_EMAILS: "maya@northwind.example,server-is-down@example.com",
};

/** Builds the app; the build may use the network, for the fonts. */
async function buildApp() {
  const result = await run(process.execPath, [next, "build"], { env, timeoutMs: 600_000 });
  fs.writeFileSync(path.join(out, "build.log"), result.output);
  if (result.code !== 0) fail(`The production build failed:\n${result.output.split("\n").slice(-60).join("\n")}`);
}
async function seed() {
  for (const file of ["help-demo-seed.ts", "engage-demo-seed.ts", "test/queue-seed.ts"]) {
    const result = await runScript(file, { env: { ...env, NODE_ENV: "test" } });
    if (result.code !== 0) fail(`${file} failed:\n${result.output}`);
  }
}
await Promise.all([build && buildApp(), seed()]);
console.log(`Ready to check after ${((Date.now() - startedAt) / 1000).toFixed(0)} s`);

appPort = await freePort();
const appLog = fs.openSync(path.join(out, "app.log"), "w");
const app = spawn(process.execPath, [next, "start", "-H", "127.0.0.1", "-p", String(appPort)], {
  cwd: root,
  env: { ...env, NODE_OPTIONS: [NO_NETWORK, pathToFileURL(path.join(root, "scripts/test/fake-platforms.mjs")).href].map(preload).join(" ") },
  windowsHide: true,
  stdio: ["ignore", appLog, appLog],
});
process.once("exit", () => app.kill());

const checksStartedAt = Date.now();
let result = { code: 1, output: "" };
const started = await waitFor(`${ORIGIN}/api/health`, 60_000);
if (started && serve) {
  console.log(`${ORIGIN} is open: sign in as maya@northwind.example with ${SIGN_IN_CODE}. Ctrl+C closes it.`);
  await new Promise(() => {});
}
if (started) {
  result = await run(process.env.CUE_TEST_PYTHON ?? "python", [path.join("scripts", "test", "browser.py"), ...only], {
    env: { ...env, CUE_TEST_APP_URL: ORIGIN, CUE_TEST_CODE: SIGN_IN_CODE, CUE_TEST_OUT: out, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
    timeoutMs: 300_000,
  });
} else {
  result.output = `Cue didn't start:\n${fs.readFileSync(path.join(out, "app.log"), "utf8")}`;
}
process.exit(report([judge("browser", result, checksStartedAt)], startedAt));
