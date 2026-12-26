// Shared by run-tests.mjs and run-browser-tests.mjs: throwaway databases, an
// environment with nothing real in it, and running commands.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PrismaClient } from "@prisma/client";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
/** Everything a run prints and draws; made again by openDatabases(). */
export const out = path.join(root, ".test-results");
const preload = (file) => pathToFileURL(path.join(root, "scripts/test", file)).href;
/** Preloaded into test processes: only this machine can be reached. */
export const NO_NETWORK = preload("no-network.mjs");
/** Preloaded into suites: one that hangs halfway has failed. */
export const MUST_FINISH = preload("must-finish.mjs");

export function fail(message) {
  console.error(message);
  process.exit(1);
}

const server = new URL(process.env.CUE_TEST_PG ?? "postgresql://postgres@127.0.0.1:5432");
if (!["postgres:", "postgresql:"].includes(server.protocol) || !["127.0.0.1", "localhost"].includes(server.hostname)) {
  fail("CUE_TEST_PG must be a Postgres server on this machine.");
}
export const dbUrl = (name) => Object.assign(new URL(server), { pathname: `/${name}` }).toString();
const PREFIX = "cue_t_test_";
const TEMPLATE = `${PREFIX}template`;

/**
 * Only what a program needs to start: no keys, tokens or addresses of
 * anything real. Names found in .env files are set to nothing rather than
 * left out, because Prisma and Next read .env by themselves and leave alone
 * what is already set.
 */
export function baseEnv() {
  const env = {};
  for (const key of ["PATH", "Path", "PATHEXT", "SystemRoot", "ComSpec", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LOCALAPPDATA", "LANG", "CI"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  for (const file of fs.readdirSync(root).filter((name) => /^\.env(?:\.|$)/.test(name))) {
    const full = path.join(root, file);
    if (!fs.statSync(full).isFile()) continue;
    for (const line of fs.readFileSync(full, "utf8").split(/\r?\n/)) {
      const key = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1];
      if (key) env[key] = "";
    }
  }
  return Object.assign(env, {
    NODE_ENV: "test",
    NEXT_TELEMETRY_DISABLED: "1",
    CHECKPOINT_DISABLE: "1",
    PRISMA_HIDE_UPDATE_MESSAGE: "1",
    TOKEN_ENC_KEY: "0".repeat(64),
    DATABASE_URL: dbUrl(TEMPLATE),
    DIRECT_URL: dbUrl(TEMPLATE),
  });
}

/** Runs a command to its end; resolves to its exit code and everything it printed. */
export function run(command, args, { env, timeoutMs = 120_000 }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const timer = setTimeout(() => {
      output += `\n[test] stopped after ${timeoutMs / 1000} s\n`;
      child.kill("SIGKILL");
    }, timeoutMs);
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk) => (output += chunk));
    child.on("error", (error) => (output += `\n${error.message}\n`));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, output });
    });
  });
}

/** Runs one of the TypeScript scripts, cut off from the network. `also` is preloaded too. */
export const runScript = (file, options, also = []) =>
  run(process.execPath, [NO_NETWORK, ...also, "tsx"].flatMap((m) => ["--import", m]).concat(path.join("scripts", file)), options);

export function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer().once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** Waits until `url` answers with a 2xx; false if it doesn't in time. */
export async function waitFor(url, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const answer = await fetch(url, { signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (answer?.ok) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/**
 * The databases of one run. The schema in prisma/schema.prisma is turned into
 * a template once; each suite then gets its own copy, which takes a moment.
 * One run at a time per server, or they would drop each other's databases:
 * the lock lasts as long as this one connection.
 */
export async function openDatabases() {
  const url = new URL(dbUrl("postgres"));
  url.searchParams.set("connection_limit", "1");
  const admin = new PrismaClient({ datasourceUrl: url.toString(), log: [] });
  const [lock] = await admin
    .$queryRawUnsafe("select pg_try_advisory_lock(hashtext('cue tests')) as free")
    .catch((e) => fail(`Can't reach Postgres at ${server.host}. Set CUE_TEST_PG.\n${e.message}`));
  if (!lock.free) fail(`Another test run is using the Postgres at ${server.host}. Wait for it to end, or give this one another server with CUE_TEST_PG.`);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const env = baseEnv();
  const prismaCli = path.join(root, "node_modules/prisma/build/index.js");
  const sqlFile = path.join(out, "schema.sql");
  const diff = await run(process.execPath, [prismaCli, "migrate", "diff", "--from-empty", "--to-schema-datamodel", "prisma/schema.prisma", "--script", "-o", sqlFile], { env });
  if (diff.code !== 0) fail(`Couldn't turn prisma/schema.prisma into SQL:\n${diff.output}`);
  await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${TEMPLATE} WITH (FORCE)`);
  await admin.$executeRawUnsafe(`CREATE DATABASE ${TEMPLATE}`);
  const push = await run(process.execPath, [prismaCli, "db", "execute", "--url", dbUrl(TEMPLATE), "--file", sqlFile], { env });
  if (push.code !== 0) fail(`Couldn't create the test schema:\n${push.output}`);

  // One copy at a time: Postgres refuses to copy a database that is being copied.
  let copying = Promise.resolve();
  return {
    /** A fresh database for `suite`; resolves to its URL. */
    async fresh(suite) {
      const name = PREFIX + suite;
      copying = copying.then(async () => {
        await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
        await admin.$executeRawUnsafe(`CREATE DATABASE ${name} TEMPLATE ${TEMPLATE}`);
      });
      await copying;
      return dbUrl(name);
    },
    close: () => admin.$disconnect(),
  };
}

/**
 * `next dev` and `next build` rewrite these files when they use another output
 * folder. They are put back when this process ends, also after Ctrl+C.
 */
export function keepProjectFiles() {
  const saved = ["tsconfig.json", "next-env.d.ts"].map((name) => {
    const file = path.join(root, name);
    return [file, fs.existsSync(file) ? fs.readFileSync(file) : null];
  });
  process.once("exit", () => {
    for (const [file, before] of saved) {
      if (before === null) fs.rmSync(file, { force: true });
      else if (!before.equals(fs.readFileSync(file))) fs.writeFileSync(file, before);
    }
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => process.exit(130));
}

const PASSED = /^\s*(ok|PASS)\b/;
const FAILED = /^\s*(FAIL|THREW)\b/;

/** Reads a suite's output, saves it, prints its line and returns the verdict. */
export function judge(name, { code, output }, startedAt) {
  fs.writeFileSync(path.join(out, `${name}.log`), output);
  const lines = output.split(/\r?\n/);
  const passed = lines.filter((l) => PASSED.test(l)).length;
  const failures = lines.filter((l) => FAILED.test(l));
  // A suite that reports no problem but checked nothing is broken too.
  const good = code === 0 && failures.length === 0 && passed > 0;
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`${good ? "ok  " : "FAIL"}  ${name.padEnd(14)} ${String(passed).padStart(4)} checks  ${seconds.padStart(5)} s${good ? "" : `   exit ${code}, ${failures.length} failed`}`);
  return { name, good, passed, failures, output };
}

/** Prints what went wrong and the totals; resolves to the exit code. */
export function report(results, startedAt) {
  const bad = results.filter((r) => !r.good);
  for (const r of bad) {
    const tail = r.output.trimEnd().split(/\r?\n/).slice(-60).join("\n");
    console.log(`\n${"=".repeat(70)}\n${r.name}${r.failures.length ? `\n${r.failures.join("\n")}` : ""}\n${"-".repeat(70)}\n${tail}`);
  }
  const checks = results.reduce((n, r) => n + r.passed, 0);
  console.log(`\n${results.length - bad.length} of ${results.length} suites passed, ${checks} checks, ${((Date.now() - startedAt) / 1000).toFixed(0)} s. Full output: .test-results/`);
  return bad.length ? 1 : 0;
}
