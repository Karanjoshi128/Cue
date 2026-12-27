/*
 * Runs Cue's test suites side by side, each in its own fresh database.
 *
 *   pnpm test                    every suite
 *   pnpm test approval bio       just these
 *   pnpm test --list             what there is
 *
 * Needs a Postgres server on this machine that it may create databases on:
 *   CUE_TEST_PG=postgresql://postgres@127.0.0.1:5432   (the default)
 * Every run drops and makes again the databases named cue_t_test_*, and
 * touches no others. Nothing real can be reached (see test/harness.mjs and
 * test/no-network.mjs). .github/workflows/tests.yml runs the same thing for
 * each pull request and before each deploy; docs/testing.md has the details.
 */
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { MUST_FINISH, baseEnv, fail, freePort, judge, keepProjectFiles, openDatabases, report, root, run, runScript, waitFor } from "./test/harness.mjs";

const FLAGS = { NEXT_PUBLIC_IG_AUTOMATIONS: "1", NEXT_PUBLIC_REPLY_DESK: "1" };
const META = { META_APP_SECRET: "test-secret" };

/**
 * name → the script, what it needs in its environment, `db: false` if it uses
 * no database, and `linux: true` if it only runs there. The slowest come
 * first, so the run ends sooner.
 * scripts/e2e-media-disk.ts is not here: it tests the real media server.
 */
const SUITES = {
  mobile: { file: "e2e-mobile.ts", ports: ["CUE_TEST_APP_PORT"] },
  approval: { file: "e2e-approvals.ts" },
  automations: { file: "e2e-automations.ts", env: { ...FLAGS, ...META } },
  parity: { file: "e2e-publishing-automation-parity.ts", env: { ...FLAGS, ...META } },
  connector: { file: "e2e-connector.ts", env: FLAGS },
  retention: { file: "e2e-media-retention.ts" },
  billing: { file: "e2e-billing.ts" },
  mailer: { file: "e2e-mailer.ts", ports: ["FAKE_RESEND_PORT"] },
  replydesk: { file: "e2e-reply-desk.ts", env: FLAGS },
  early: { file: "e2e-early-access.ts", env: META },
  ai: { file: "e2e-ai.ts", env: { ...FLAGS, ANTHROPIC_API_KEY: "test" } },
  alerts: { file: "e2e-alerts.ts", env: { RESEND_API_KEY: "test" } },
  bio: { file: "e2e-bio.ts" },
  postnow: { file: "e2e-post-now.ts", env: { NEXT_RUNTIME: "nodejs" } }, // so that it hears the signal to stop
  postwatch: { file: "e2e-post-watch.ts", db: false },
  plans: { file: "e2e-plan-tiers.ts" },
  limits: { file: "e2e-limits.ts" },
  queue: { file: "e2e-queue.ts" },
  timeouts: { file: "e2e-timeouts.ts" },
  watch: { file: "e2e-watch.ts" },
  responsetimes: { file: "e2e-response-times.ts" },
  logs: { file: "e2e-logs.ts", db: false },
  linkedinvideo: { file: "e2e-linkedin-video.ts", db: false },
  linkedintext: { file: "test-linkedin-text.ts", db: false },
  help: { file: "check-help.ts", db: false },
  deploy: { file: "test/deploy-script.sh", db: false, linux: true },
  backup: { file: "test/backup-script.sh", linux: true },
};

const args = process.argv.slice(2).filter((a) => a !== "--");
if (args.includes("--list")) {
  console.log(Object.keys(SUITES).join("\n"));
  process.exit(0);
}
const unknown = args.filter((a) => !(a in SUITES));
if (unknown.length) fail(`No such suite: ${unknown.join(", ")}. Choose from: ${Object.keys(SUITES).join(", ")}.`);
const chosen = Object.entries(SUITES).filter(([name]) => !args.length || args.includes(name));
const queue = chosen.filter(([, suite]) => !suite.linux || process.platform === "linux");
for (const [name] of chosen.filter((entry) => !queue.includes(entry))) console.log(`skip  ${name}: it needs Linux, GitHub runs it`);

async function runSuite(databases, name, suite) {
  const env = { ...baseEnv(), ...suite.env };
  if (suite.db !== false) env.DATABASE_URL = env.DIRECT_URL = await databases.fresh(name);
  for (const key of suite.ports ?? []) env[key] = String(await freePort());
  const startedAt = Date.now();
  let resend;
  if (env.FAKE_RESEND_PORT) {
    resend = spawn(process.execPath, [path.join(root, "scripts/fake-resend.mjs"), env.FAKE_RESEND_PORT], { env: baseEnv(), windowsHide: true, stdio: "ignore" });
    env.MAILER_RESEND_BASE_URL = `http://127.0.0.1:${env.FAKE_RESEND_PORT}`;
    await waitFor(`${env.MAILER_RESEND_BASE_URL}/__log`, 10_000);
  }
  const options = { env, timeoutMs: 180_000 };
  const result = suite.file.endsWith(".sh")
    ? await run("bash", [path.join("scripts", suite.file)], options)
    : await runScript(suite.file, options, [MUST_FINISH]);
  resend?.kill();
  return judge(name, result, startedAt);
}

const startedAt = Date.now();
const databases = await openDatabases();
keepProjectFiles();
const results = [];
const lanes = Math.max(2, Math.min(6, Math.floor(os.availableParallelism() * 0.75)));
await Promise.all(
  Array.from({ length: Math.min(lanes, queue.length) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) results.push(await runSuite(databases, ...next));
  }),
);
await databases.close();
process.exit(report(results, startedAt));
