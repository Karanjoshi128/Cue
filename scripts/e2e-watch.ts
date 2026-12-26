/*
 * The alerts: the watcher on the server (ops/oracle-vm/cue-watch.mjs), what
 * Cue tells it about the scheduled jobs (/api/cron/watch), and the look from
 * outside (scripts/watch-from-outside.mjs). Runs days of checks against a
 * pretend server in a moment, and the real route handler against a THROWAWAY
 * local Postgres:
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:55432/cue_test \
 *   TOKEN_ENC_KEY=<64 hex> npx tsx scripts/e2e-watch.ts
 * The nightly backup's own report is tested by scripts/test/backup-script.sh.
 */
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { pathToFileURL } from "url";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { CRON_JOBS, readJobs } from "@/lib/cron-jobs";
import { GET, POST } from "@/app/api/cron/watch/route";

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

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SECRET = "watch-secret";
const env = { RESEND_API_KEY: "re_test", PLATFORM_ADMIN_EMAILS: "one@test.local, two@test.local", CRON_SECRET: SECRET };

interface Mail {
  subject: string;
  text: string;
  to: string[];
  from: string;
  key: string;
  at: number;
}
/** What the two programs export; they are plain JavaScript. `on` is the world around them. */
interface State {
  problems: Record<string, { seen: number; told: boolean }>;
}
interface Watcher {
  NOTHING_YET: State;
  look(env: object, on: object): Promise<unknown[]>;
  check(env: object, now: number, on: object): Promise<string>;
}
interface Outside {
  look(secret: string, on: object): Promise<string[]>;
  lookAgain(secret: string, on: object, wait: (ms: number) => Promise<void>): Promise<string[]>;
}
type Job = { name: string; label: string; state: string; everyMs: number | null; lastRunAt: string | null; error: string | null };

const badJob = (name: string, state: string, error: string | null = null): Job => {
  const { label, everyMs } = CRON_JOBS.find((j) => j.name === name)!;
  return { name, label, state, everyMs, lastRunAt: "2026-12-26T20:30:00.000Z", error };
};

async function main() {
  const [{ db }] = await prisma.$queryRaw<{ db: string }[]>`select current_database() as db`;
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "") || !db.includes("test")) {
    throw new Error(`Refusing to run against ${db}: needs a local database with "test" in its name.`);
  }
  const { check: checkOnce, look, NOTHING_YET } = (await import("../ops/oracle-vm/cue-watch.mjs")) as unknown as Watcher;
  const outside = (await import("./watch-from-outside.mjs")) as unknown as Outside;

  /** A server where everything works, until a test breaks something. */
  function newServer() {
    const units = ["caddy", "cue-auth", "postgresql@17-main", "garage", "pm2-cue"];
    const server = {
      now: Date.parse("2026-12-27T00:04:00Z"),
      state: structuredClone(NOTHING_YET),
      canSave: true,
      stopped: {} as Record<string, string>,
      app: 200 as number | string,
      signIn: 200 as number | string,
      address: "127.0.0.1",
      used: { "/": 0.25, "/srv/garage": 0.03 } as Record<string, number>,
      jobs: [] as Job[],
      jobList: 200,
      /** "LOST": the email goes out, but the answer doesn't arrive. */
      resend: 200 as number | string,
      mails: [] as Mail[],
      tries: [] as Mail[],
      reports: [] as { problems: number; undelivered: string | null }[],
      line: "",
      on: {
        site: "https://trycue.space",
        run: async () => units.map((u) => server.stopped[u] ?? "active").join("\n") + "\n",
        lookup: async () => ({ address: server.address, family: 4 }),
        statfs: async (disk: string) => {
          if (!(disk in server.used)) throw new Error("ENOENT");
          return { blocks: 1000, bavail: Math.round(1000 * (1 - server.used[disk])) };
        },
        load: async () => structuredClone(server.state),
        // Through JSON, as on the server.
        save: async (state: State) => {
          if (!server.canSave) throw new Error("ENOSPC");
          server.state = JSON.parse(JSON.stringify(state));
        },
        fetch: async (url: string, init: RequestInit) => {
          const answer = (status: number | string, body: unknown = "") => {
            if (typeof status === "string") throw Object.assign(new TypeError("fetch failed"), { cause: { code: status } });
            return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
          };
          const path = new URL(url).pathname;
          if (path === "/api/health") return answer(server.app);
          if (path === "/auth/v1/health") return answer(server.signIn);
          if (path === "/api/cron/watch") {
            if (new Headers(init.headers).get("authorization") !== `Bearer ${SECRET}`) return answer(401);
            if (server.app !== 200) return answer(server.app);
            if (init.method !== "POST") return answer(server.jobList, { ok: true, jobs: server.jobs });
            server.reports.push(JSON.parse(String(init.body)));
            return answer(200, { ok: true });
          }
          if (url !== "https://api.resend.com/emails") throw new Error(`Nobody expected ${url}`);
          const mail = { ...JSON.parse(String(init.body)), key: new Headers(init.headers).get("idempotency-key"), at: server.now } as Mail;
          server.tries.push(mail);
          if (server.resend !== 200 && server.resend !== "LOST") return answer(server.resend, "a reason");
          // Resend sends one email for each key.
          const before = server.mails.find((m) => m.key === mail.key);
          if (!before) server.mails.push(mail);
          if (server.resend === "LOST") return answer("ETIMEDOUT");
          return before && before.text !== mail.text ? answer(409, { name: "invalid_idempotent_request" }) : answer(200);
        },
      },
      /** Lets checks pass, one every five minutes; returns the emails they sent. */
      async checks(n = 1) {
        const before = server.mails.length;
        for (let i = 0; i < n; i++) {
          server.now += 5 * MINUTE;
          server.line = await checkOnce(env, server.now, server.on);
        }
        return server.mails.slice(before);
      },
    };
    return server;
  }

  console.log("one story, three emails");
  let s = newServer();
  check("a day where all is well: no email", (await s.checks(288)).length === 0 && s.line === "all fine | nothing to send", s.line);
  check("Cue hears of every check that is done", s.reports.length === 288 && JSON.stringify(s.reports[0]) === '{"problems":0,"undelivered":null}', s.reports[0]);
  s.app = 502;
  check("Cue stops: nothing yet, it may be a restart", (await s.checks()).length === 0);
  s.app = 200;
  await s.checks();
  check("it was one: nobody hears of it", s.mails.length === 0 && Object.keys(s.state.problems).length === 0);
  s.app = 502;
  let [mail, ...more] = await s.checks(2);
  check("stopped at two checks in a row: an email", mail?.subject === "Cue alert: Cue doesn't answer" && !more.length, mail?.subject);
  check("...to every platform admin, from Cue", mail?.to.join() === "one@test.local,two@test.local" && mail.from === "Cue <alerts@trycue.space>", mail);
  check("...with the answer, since when, and what to do", ["error 502", "Since 28 Dec, 05:49 IST", "cue-deploy rollback", "/admin/system", "#alerts"].every((w) => mail.text.includes(w)), mail.text);
  check("no second email for hours", (await s.checks(12 * 23)).length === 0);
  [mail, ...more] = await s.checks(12 * 2);
  check("a reminder after a day", mail?.subject === "Cue reminder: not fixed for 24 hours (Cue)" && !more.length, mail?.subject);
  [mail, ...more] = await s.checks(12 * 24);
  check("and one a day after that", mail?.subject === "Cue reminder: not fixed for 2 days (Cue)" && !more.length, mail?.subject);
  s.app = 200;
  check("it answers again: nothing yet, it may not last", (await s.checks(2)).length === 0);
  s.app = 502;
  check("it didn't: still the same story", (await s.checks(3)).length === 0);
  s.app = 200;
  [mail, ...more] = await s.checks(12);
  check("it lasts: one email that it works again", mail?.subject === "Cue: works again (Cue)" && !more.length && mail.text.includes("Nothing else is wrong."), mail);
  check("and then it's forgotten", Object.keys(s.state.problems).length === 0);

  console.log("\nseveral at once");
  s = newServer();
  s.stopped = { "cue-auth": "failed" };
  s.signIn = 502;
  [mail, ...more] = await s.checks(2);
  check("two things: one email", mail?.subject === "Cue alert: 2 problems (Sign-in server (cue-auth), Sign-in)" && !more.length, mail?.subject);
  s.used["/"] = 0.91;
  [mail, ...more] = await s.checks(2);
  check("a third later: a new email about that one", mail?.subject === "Cue alert: System disk 91% full" && !more.length, mail?.subject);
  check("...that names the open ones below it", mail.text.indexOf("System disk") < mail.text.indexOf("Sign-in server") && mail.text.includes("Sign-in doesn't answer"), mail.text);
  s.stopped = {};
  s.signIn = 200;
  [mail, ...more] = await s.checks(6);
  check("two fixed, one not: the email says both", mail?.subject === "Cue: works again (Sign-in server (cue-auth), Sign-in)" && mail.text.includes("System disk 91% full") && !mail.text.includes("Nothing else"), mail);

  console.log("\neverything it looks at");
  const alone = async (change: (server: ReturnType<typeof newServer>) => void) => {
    const server = newServer();
    change(server);
    return (await server.checks(2)).map((m) => m.subject).join(" + ");
  };
  for (const [unit, name] of [["caddy", "Web server (caddy)"], ["cue-auth", "Sign-in server (cue-auth)"], ["postgresql@17-main", "Database (Postgres)"], ["garage", "Media storage (garage)"], ["pm2-cue", "App manager (pm2-cue)"]]) {
    const subject = await alone((x) => (x.stopped[unit] = "inactive"));
    check(`${unit} stopped`, subject === `Cue alert: ${name} stopped (inactive)`, subject);
  }
  check("a service that is reloading is fine", (await alone((x) => (x.stopped.caddy = "reloading"))) === "");
  check("one that keeps crashing isn't", (await alone((x) => (x.stopped["cue-auth"] = "activating"))) === "Cue alert: Sign-in server (cue-auth) stopped (activating)");
  check("no answer at all", (await alone((x) => (x.app = "ECONNREFUSED"))) === "Cue alert: Cue doesn't answer");
  check("the system disk at 84% is fine, at 86% it isn't", (await alone((x) => (x.used["/"] = 0.84))) === "" && (await alone((x) => (x.used["/"] = 0.86))) === "Cue alert: System disk 86% full");
  check("a disk that can't be read isn't called full", (await alone((x) => void delete x.used["/srv/garage"])) === "");
  // As big as the real one. From this moment on no upload fills it any further.
  const cueLeavesIt = 1 - (15 * 1024 ** 3) / (97.87 * 1024 ** 3);
  check("the media disk is told before Cue stops using it", (await alone((x) => (x.used["/srv/garage"] = 0.79))) === "" && (await alone((x) => (x.used["/srv/garage"] = cueLeavesIt - 0.01))) === "Cue alert: Media disk 83% full");
  check("sign-in that goes through the internet", (await alone((x) => (x.address = "203.0.113.9"))) === "Cue alert: Cue's own way to sign-in goes through the internet");
  check("a list of jobs that can't be read", (await alone((x) => (x.jobList = 500))) === "Cue alert: The list of scheduled jobs can't be read");

  console.log("\nscheduled jobs");
  s = newServer();
  s.jobs = [badJob("backup", "failed", "Failed while saving the database (exit code 1).")];
  [mail] = await s.checks(2);
  check("a failed backup: what went wrong and how to run it again", mail?.subject === "Cue alert: Nightly backup failed" && ["saving the database", "sudo cue-backup"].every((w) => mail.text.includes(w)), mail);
  s.app = 502;
  const down = await s.checks(12);
  check("Cue goes down as well: nobody says the backup works again", down.length === 1 && down[0].subject === "Cue alert: Cue doesn't answer" && down[0].text.includes("Nightly backup failed"), down.map((m) => m.subject));
  s.app = 200;
  s.jobs = [];
  check("both are fixed: one email", (await s.checks(6)).map((m) => m.subject).join() === "Cue: works again (Nightly backup, Cue)");
  check("one that never ran", (await alone((x) => (x.jobs = [badJob("mailer", "never")]))) === "Cue alert: Mailer has never run");
  // A job is late after an outage, until its next run.
  for (const [name, label, afterMinutes] of [["publish", "Publisher", 10], ["mailer", "Mailer", 10], ["media-retention", "Video clean-up", 65], ["backup", "Nightly backup", 65]] as const) {
    s = newServer();
    s.jobs = [badJob(name, "late")];
    const early = await s.checks(afterMinutes / 5);
    [mail] = await s.checks();
    check(`a late ${name} has ${afterMinutes} minutes for its next run`, early.length === 0 && mail?.subject === `Cue alert: ${label} stopped` && mail.text.includes("Last run: 27 Dec, 02:00 IST."), [early.map((m) => m.subject), mail]);
  }
  s = newServer();
  s.jobList = 500;
  await s.checks(2);
  s.app = 502;
  await s.checks(12);
  s.app = 200;
  await s.checks(12);
  check("the list can't be read, and Cue goes down too: nobody says the list works again", s.mails.map((m) => m.subject).join() === "Cue alert: The list of scheduled jobs can't be read,Cue alert: Cue doesn't answer,Cue: works again (Cue)", s.mails.map((m) => m.subject));

  console.log("\nwhen the email can't go out");
  s = newServer();
  s.stopped.garage = "failed";
  s.resend = 422;
  await s.checks(4);
  check("it's tried again at each check", s.tries.length === 3 && s.mails.length === 0 && s.line.includes("COULDN'T SEND"), s.line);
  check("Cue's own System page learns why", s.reports.at(-1)?.undelivered === "Resend answered 422: a reason" && s.reports[0].undelivered === null, s.reports.at(-1));
  check("each of those tries is a new email to Resend", new Set(s.tries.map((m) => m.key)).size === 3);
  s.resend = 200;
  check("and it arrives once that works", (await s.checks(5)).map((m) => m.subject).join() === "Cue alert: Media storage (garage) stopped (failed)" && s.reports.at(-1)?.undelivered === null);
  s.stopped = {};
  await s.checks(3);
  check("the next one is another email", s.mails.length === 2 && s.mails[0].key !== s.mails[1].key);

  s = newServer();
  s.resend = 429;
  s.signIn = 502;
  await s.checks(24);
  s.signIn = 200;
  await s.checks(2);
  s.resend = 200;
  [mail, ...more] = await s.checks(12);
  check("over before anyone could be told: one email still tells it", mail?.subject === "Cue: works again (Sign-in)" && mail.text.includes("(doesn't answer from 27 Dec, 05:39 IST)") && !more.length, mail);

  s = newServer();
  s.resend = "LOST";
  s.jobs = [badJob("mailer", "failed", "No answer.")];
  for (let i = 0; i < 4; i++) {
    s.jobs[0].lastRunAt = new Date(s.now).toISOString();
    await s.checks();
  }
  s.resend = 200;
  s.jobs[0].lastRunAt = new Date(s.now).toISOString();
  await s.checks();
  check("only the answers got lost: one email", s.tries.length === 4 && s.mails.length === 1 && s.line.includes("sent \""), [s.tries.length, s.mails.length, s.line]);
  s.jobs = [];
  check("...and Cue goes on from there", (await s.checks(12)).map((m) => m.subject).join() === "Cue: works again (Mailer)", s.line);

  const nobody = newServer();
  nobody.stopped.caddy = "failed";
  let line = "";
  for (let i = 0; i < 2; i++) line = await checkOnce({ CRON_SECRET: SECRET }, (nobody.now += 5 * MINUTE), nobody.on);
  check("nobody to send to: said in the log", line.includes("PLATFORM_ADMIN_EMAILS isn't set"), line);

  console.log("\nnot too many emails: sign-in codes need them too");
  /** The most emails in any 24 hours. */
  const busiest = (mails: Mail[]) => Math.max(...mails.map(({ at }) => mails.filter((m) => m.at >= at && m.at < at + DAY).length));
  s = newServer();
  for (const [wrong, fine] of [[2, 3], [2, 4], [2, 10], [6, 6], [12, 12]]) {
    const server = newServer();
    for (let i = 0; i < (2 * 288) / (wrong + fine); i++) {
      server.app = 502;
      await server.checks(wrong);
      server.app = 200;
      await server.checks(fine);
    }
    const most = busiest(server.mails);
    check(`wrong for ${wrong * 5} minutes, fine for ${fine * 5}, for two days: ${most} emails a day`, most <= 7, server.mails.map((m) => m.subject));
    if (fine === 3) s = server;
  }
  s.stopped["postgresql@17-main"] = "failed";
  check("something new is told at once all the same", (await s.checks(2)).map((m) => m.subject).join() === "Cue alert: Database (Postgres) stopped (failed)", s.line);
  s.stopped = {};
  await s.checks(2 * 288);
  check("in the end it works again", s.mails.at(-1)?.subject === "Cue: works again (Cue)" && Object.keys(s.state.problems).length === 0, s.mails.slice(-3).map((m) => m.subject));
  s.app = 502;
  await s.checks(2);
  s.app = 200;
  check("a quiet day later it's as quick as ever", (await s.checks(3)).map((m) => m.subject).join() === "Cue: works again (Cue)");

  s = newServer();
  let quiet: Mail[] = [];
  for (const fine of [3, 12, 48, 192, 288]) {
    s.app = 502;
    await s.checks(2);
    s.app = 200;
    quiet = await s.checks(fine);
  }
  check("one that kept coming back: a whole quiet day is enough to say that it works again", quiet.at(-1)?.subject === "Cue: works again (Cue)" && !Object.keys(s.state.problems).length, quiet.map((m) => m.subject));

  s = newServer();
  for (let i = 0; i < 120; i++) {
    s.now += 25 * MINUTE;
    await s.checks();
  }
  check("a server that stops every half hour: the brake holds, 16 a day at most", busiest(s.mails) > 12 && busiest(s.mails) <= 16, busiest(s.mails));
  check("the eighth email says so", !s.mails[6].text.includes("in 24 hours") && s.mails[7].text.includes("This is email number 8 in 24 hours. The next one comes in 3 hours at the earliest"), s.mails[7].text);
  const none = s.mails.length;
  for (let waited = 0; waited < 40 && s.mails.length === none; waited++) await s.checks();
  check("what was held back is still told", s.mails.length === none + 1 && s.mails.at(-1)!.subject.startsWith("Cue alert: the server was off"), s.mails.at(-1));

  console.log("\nwhen it can't save what it knows");
  s = newServer();
  await s.checks(3);
  s.app = 502;
  await s.checks();
  s.canSave = false;
  const broke = await s.checks().then(() => null, (e: Error) => e.message);
  check("it sends nothing, or it would send the same at every check", broke === "ENOSPC" && s.tries.length === 0, broke);
  s.app = 200;
  const heard = s.reports.length;
  await s.checks().catch(() => null);
  check("...and Cue isn't told that the check was done", s.reports.length === heard);

  console.log("\nthe server itself was off");
  s = newServer();
  await s.checks(3);
  s.now += 3 * MINUTE;
  check("a restart of a few minutes: nothing", (await s.checks()).length === 0);
  s.now += 2 * HOUR;
  [mail, ...more] = await s.checks(12);
  check("two hours: one email once it's back", mail?.subject === "Cue alert: the server was off for 2 hours" && !more.length, mail?.subject);
  check("...that says from when to when, and that all is well now", mail.text.includes("No checks ran from 27 Dec, 05:57 IST to 27 Dec, 08:02 IST.") && mail.text.includes("Nothing is wrong now."), mail.text);
  s.now += 2 * HOUR;
  s.stopped["postgresql@17-main"] = "failed";
  s.app = 503;
  const back = await s.checks(2);
  check("it's back, but the database isn't: the first email doesn't say that all is well", back[0]?.subject === "Cue alert: the server was off for 2 hours" && back[0].text.includes("Not working at this check, maybe only for a moment: Database (Postgres), Cue.") && !back[0].text.includes("Nothing"), back[0]?.text);
  check("...and the second one tells it", back[1]?.subject === "Cue alert: 2 problems (Database (Postgres), Cue)", back[1]?.subject);
  s.stopped = {};
  s.app = 200;
  await s.checks(3);
  s.now += HOUR;
  s.stopped.garage = "failed";
  s.resend = 500;
  await s.checks();
  s.resend = 200;
  [mail, ...more] = await s.checks(3);
  check("it's back but storage isn't, and the first email fails: both are told", mail?.subject === "Cue alert: Media storage (garage) stopped (failed)" && mail.text.includes("No checks ran from") && !more.length, mail);
  const first = await checkOnce(env, Date.parse("2026-12-27T00:04:00Z"), newServer().on);
  check("the very first check doesn't think so", first === "all fine | nothing to send", first);

  console.log("\nwhat Cue tells the watcher");
  process.env.CRON_SECRET = SECRET;
  const ask = (method: "GET" | "POST", body?: unknown, secret = SECRET) =>
    new NextRequest("http://localhost:3100/api/cron/watch", {
      method,
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const fine = { problems: 0, undelivered: null };
  const stoppedJobs = async () => ((await (await GET(ask("GET"))).json()) as { jobs: Job[] }).jobs;
  const names = async () => (await stoppedJobs()).map((j) => `${j.name} ${j.state}`).join(", ");
  const ran = (name: string, ago: number, ok = true, error: string | null = null) => {
    const data = { lastRunAt: new Date(Date.now() - ago), ok, error };
    return prisma.cronHeartbeat.upsert({ where: { name }, create: { name, ...data }, update: data });
  };
  await prisma.cronHeartbeat.deleteMany();

  check("without the secret: nothing", (await POST(ask("POST", fine, "wrong"))).status === 401 && (await GET(ask("GET", undefined, "wrong"))).status === 401);
  check("...and nothing is written", (await prisma.cronHeartbeat.count()) === 0);
  let seen = await (await GET(ask("GET"))).json();
  check("from outside: a watcher that never ran isn't fine", seen.ok === false && seen.state === "never" && (await prisma.cronHeartbeat.count()) === 0, seen);
  check("a report that makes no sense is refused", (await POST(ask("POST", {}))).status === 400 && (await POST(ask("POST", { problems: -1, undelivered: null }))).status === 400);

  const off = await names();
  check("nothing has run yet: every job that is in use", off === "publish never, mailer never, media-retention never, backup never", off);
  const ws = await prisma.workspace.create({ data: { name: "Watch", earlyFeatures: ["reply_desk"] } });
  const early = await names();
  check("a job counts from the day one workspace uses it", early.includes("reply-desk never") && !early.includes("automations"), early);

  for (const job of CRON_JOBS) await ran(job.name, 1000);
  check("all of them ran: nothing to say", (await names()) === "");
  const lastRuns: [string, number, number][] = [
    ["publish", 14 * MINUTE, 16 * MINUTE],
    ["mailer", 2.5 * MINUTE, 3.5 * MINUTE],
    ["reply-desk", 14 * MINUTE, 16 * MINUTE],
    ["media-retention", 2.9 * HOUR, 3.1 * HOUR],
    ["backup", 25.5 * HOUR, 26.5 * HOUR],
  ];
  for (const [name, enough, tooLong] of lastRuns) {
    await ran(name, enough);
    const before = await names();
    await ran(name, tooLong);
    const after = await names();
    await ran(name, 1000);
    check(`${name} is late, but not too early`, before === "" && after === `${name} late`, { before, after });
  }
  await ran("backup", 1000, false, "Failed while encrypting the backup (exit code 1).");
  const jobs = await stoppedJobs();
  check("a failed run, with its reason", jobs.length === 1 && jobs[0].state === "failed" && jobs[0].label === "Nightly backup" && jobs[0].everyMs === DAY && jobs[0].error?.includes("encrypting"), jobs);
  await ran("something-new", 1000, false, "It broke.");
  check("also of a job nobody put in the list", (await names()).includes("something-new failed"));
  await prisma.cronHeartbeat.delete({ where: { name: "something-new" } });

  await POST(ask("POST", { problems: 2, undelivered: null }));
  let watcher = (await readJobs()).find((j) => j.name === "watch")!;
  check("the watcher has a row of its own on Admin > System", watcher.state === "running" && JSON.stringify(watcher.heartbeat?.summary) === '{"problems":2}');
  seen = await (await GET(ask("GET"))).json();
  check("from outside: it runs", seen.ok === true && seen.state === "running");
  await ran("watch", 16 * MINUTE);
  seen = await (await GET(ask("GET"))).json();
  check("from outside: it stopped", seen.ok === false && seen.state === "late", seen);
  await POST(ask("POST", { problems: 1, undelivered: "Resend answered 401: no" }));
  watcher = (await readJobs()).find((j) => j.name === "watch")!;
  seen = await (await GET(ask("GET"))).json();
  check("one that can't send email isn't fine either", watcher.state === "failed" && watcher.heartbeat?.error?.includes("Resend answered 401") && seen.ok === false && seen.state === "failed", watcher);

  // The two halves together: the real watcher asks the real route.
  const whole = newServer();
  const pretend = whole.on.fetch;
  whole.on.fetch = (url, init) => {
    if (!url.endsWith("/api/cron/watch")) return pretend(url, init);
    return (init.method === "POST" ? POST : GET)(new NextRequest(url, init as ConstructorParameters<typeof NextRequest>[1]));
  };
  [mail] = await whole.checks(2);
  check("the watcher and Cue understand each other", mail?.subject === "Cue alert: Nightly backup failed" && mail.text.includes("Failed while encrypting the backup"), mail);
  await ran("backup", 1000);
  check("...also about good news", (await whole.checks(3)).map((m) => m.subject).join() === "Cue: works again (Nightly backup)" && (await look(env, whole.on)).length === 0);
  watcher = (await readJobs()).find((j) => j.name === "watch")!;
  check("...and its own row is up to date", watcher.state === "running" && Date.now() - watcher.heartbeat!.lastRunAt.getTime() < MINUTE, watcher);
  await prisma.workspace.delete({ where: { id: ws.id } });

  console.log("\nthe program itself, as systemd starts it");
  const dir = mkdtempSync(path.join(tmpdir(), "cue-watch-"));
  const at = (...name: string[]) => path.join(dir, ...name);
  mkdirSync(at("run"));
  mkdirSync(at("lib"));
  // Loaded first: a server where only Cue is down, at a time the test sets.
  writeFileSync(
    at("stand-ins.mjs"),
    `import child from "node:child_process";
    import dns from "node:dns/promises";
    import fs from "node:fs";
    import promises from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    Object.assign(process.env, ${JSON.stringify(env)});
    process.loadEnvFile = (file) => fs.appendFileSync(${JSON.stringify(at("asked"))}, "env " + file + "\\n");
    const now = Date.now;
    Date.now = () => now() + Number(process.env.LATER_MS);
    child.execFile = (command, args, options, done) => done(null, "active\\n".repeat(args.length - 1));
    dns.lookup = async () => ({ address: "127.0.0.1" });
    promises.statfs = async () => ({ blocks: 100, bavail: 90 });
    globalThis.fetch = async (url, init) => {
      if (url.includes("resend")) fs.appendFileSync(${JSON.stringify(at("mails"))}, JSON.parse(init.body).subject + "\\n");
      return new Response("{}", { status: url.endsWith("/api/health") ? 503 : 200 });
    };
    syncBuiltinESMExports();`,
  );
  const program = (minutes: number, places: { run?: string; lib?: string } = {}, ...args: string[]) => {
    try {
      return execFileSync(process.execPath, ["--import", pathToFileURL(at("stand-ins.mjs")).href, "ops/oracle-vm/cue-watch.mjs", ...args], {
        encoding: "utf8",
        stdio: "pipe",
        env: { ...process.env, NODE_OPTIONS: "", RUNTIME_DIRECTORY: at(places.run ?? "run"), STATE_DIRECTORY: at(places.lib ?? "lib"), LATER_MS: String(minutes * MINUTE) },
      }).trim();
    } catch (e) {
      return `it broke: ${(e as { stderr: string }).stderr}`;
    }
  };
  const sent = () => (existsSync(at("mails")) ? readFileSync(at("mails"), "utf8").trim().split("\n") : []);
  const kept = (place: string) => JSON.parse(readFileSync(at(place, "state.json"), "utf8")) as State & { checkedAt: number };
  let said = [program(0), program(5), program(10)];
  check("down at three checks: one email, at the second", said[0].endsWith("nothing to send") && said[1].endsWith('sent "Cue alert: Cue doesn\'t answer"') && said[2].endsWith("nothing to send") && sent().length === 1, said);
  check("it reads Cue's own settings", readFileSync(at("asked"), "utf8").startsWith("env /srv/cue/shared/.env\n"));
  check("it remembers in both places", JSON.stringify(kept("run")) === JSON.stringify(kept("lib")) && "app" in kept("run").problems);
  // A folder that isn't one can't be written to.
  said = [program(15, { lib: "asked" }), program(20, { lib: "asked" }), program(60, { lib: "asked" })];
  check("the disk is full: memory is enough, and nothing is sent twice", said[1].endsWith("nothing to send") && sent().length === 2 && sent()[1].startsWith("Cue alert: the server was off for 40 minutes"), [said, sent()]);
  check("the newer of the two counts", program(65).endsWith("nothing to send") && sent().length === 2, sent());
  const before = kept("lib").problems.app;
  rmSync(at("run", "state.json"));
  check("after a restart it goes on from the disk", program(70).endsWith("nothing to send") && before.told && kept("run").problems.app.seen === before.seen + 1, [before, kept("run")]);
  writeFileSync(at("lib", "state.json"), "{}");
  writeFileSync(at("run", "state.json"), '{"checkedAt":');
  said = [program(100), program(105)];
  check("files that make no sense: it starts again", said[0].endsWith("nothing to send") && said[1].includes("sent") && sent().length === 3, said);
  const nowhere = program(110, { run: "asked", lib: "asked" });
  check("nowhere to write: it says so and fails", nowhere.startsWith("it broke") && nowhere.includes("It can't save what it knows"), nowhere);
  check("--look says what is wrong and sends nothing", program(0, {}, "--look").startsWith("Cue doesn't answer. It answered with error 503.") && sent().length === 3);
  check("--test sends one, and an option it doesn't know is refused", program(0, {}, "--test") === "sent" && sent()[3] === "Cue: test alert" && program(0, {}, "--tset").includes("Unknown option --tset"));
  rmSync(dir, { recursive: true });

  console.log("\nthe list of jobs and the server's timers");
  const cron = readFileSync("ops/oracle-vm/06-cron.sh", "utf8");
  const timers = [...cron.matchAll(/^ {2}"([a-z-]+)\|([^|]+)\|\d+"$/gm)].map(([, name, calendar]) => [name, calendar] as const);
  const everyMs = (calendar: string) => (calendar === "*:*" ? MINUTE : /^\*:\d+\/\d+$/.test(calendar) ? Number(calendar.split("/")[1]) * MINUTE : /^\*:\d+$/.test(calendar) ? HOUR : NaN);
  const own = [
    ["backup", readFileSync("ops/oracle-vm/07-backup.sh", "utf8").match(/OnCalendar=\*-\*-\* \d\d:\d\d:00 UTC/) ? DAY : NaN],
    ["watch", everyMs(readFileSync("ops/oracle-vm/10-watch.sh", "utf8").match(/OnCalendar=(.+)/)![1])],
  ];
  const installed = [...timers.map(([name, calendar]) => [name, everyMs(calendar)]), ...own];
  check("the same jobs, as often", timers.length === 5 && JSON.stringify(installed) === JSON.stringify(CRON_JOBS.map((j) => [j.name, j.everyMs])), installed);
  const source = readFileSync("ops/oracle-vm/cue-watch.mjs", "utf8");
  check("the watcher needs nothing but Node", [...source.matchAll(/^import .* from "(.+)";$/gm)].every(([, from]) => from.startsWith("node:")));
  check("its emails link to a part of the runbook that is there", /^## Alerts$/m.test(readFileSync("docs/oracle-vm-runbook.md", "utf8")) && source.includes("oracle-vm-runbook.md#alerts"));

  console.log("\nfrom outside");
  const answers: Record<string, () => Response> = {
    "https://trycue.space/api/health": () => new Response("{}"),
    "https://trycue.space/login": () => new Response("<html>"),
    "https://trycue.space/auth/v1/health": () => new Response("{}"),
    "https://files.trycue.space/": () => new Response("", { status: 404 }),
    "https://trycue.space/api/cron/watch": () => Response.json({ ok: true, state: "running" }),
  };
  const asked: [string, string | null][] = [];
  const days: Record<string, number> = { "trycue.space": 60, "files.trycue.space": 60 };
  const world = {
    site: "https://trycue.space",
    media: "https://files.trycue.space",
    fetch: async (url: string, init: RequestInit) => {
      asked.push([url, new Headers(init.headers).get("authorization")]);
      return answers[url]();
    },
    daysLeft: async (host: string) => days[host],
  };
  const waits: number[] = [];
  const again = (then?: () => void) => {
    waits.length = 0;
    return outside.lookAgain(SECRET, world, async (ms: number) => {
      waits.push(ms);
      then?.();
    });
  };
  const seenWith = async (url: string, answer: () => Response) => {
    const before = answers[url];
    answers[url] = answer;
    const found = await outside.look(SECRET, world);
    answers[url] = before;
    return found.join(" + ");
  };
  check("all is well: done at once", (await again()).length === 0 && waits.length === 0);
  check("only Cue's cron route is told the secret", asked.length === 5 && asked.every(([url, auth]) => (url.endsWith("/api/cron/watch") ? auth === `Bearer ${SECRET}` : auth === null)), asked);
  const refused = () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  };
  check("Cue answers with an error", (await seenWith("https://trycue.space/api/health", () => new Response("", { status: 503 }))) === "Cue: error 503");
  check("the login page is gone", (await seenWith("https://trycue.space/login", () => new Response("", { status: 404 }))) === "Login page: error 404");
  check("no answer from sign-in", (await seenWith("https://trycue.space/auth/v1/health", refused)) === "Sign-in server: no answer (ECONNREFUSED)");
  check("media storage is down", (await seenWith("https://files.trycue.space/", () => new Response("", { status: 502 }))) === "Media storage: error 502");
  check("the watcher stopped", (await seenWith("https://trycue.space/api/cron/watch", () => Response.json({ ok: false, state: "late" }))) === 'The watcher on the server: its state is "late", see Admin > System');
  check("the watcher can't be asked", (await seenWith("https://trycue.space/api/cron/watch", () => new Response("", { status: 401 }))) === "The watcher on the server: error 401");
  days["files.trycue.space"] = 9.9;
  check("a certificate that isn't renewed", (await outside.look(SECRET, world)).join() === "Certificate of files.trycue.space: good for only 9 more days");
  days["files.trycue.space"] = 10;
  check("ten days are still fine", (await outside.look(SECRET, world)).length === 0);

  const log = console.log;
  const quietly = async (then?: () => void) => {
    console.log = () => {};
    return again(then).finally(() => (console.log = log));
  };
  const health = answers["https://trycue.space/api/health"];
  answers["https://trycue.space/api/health"] = refused;
  let found = await quietly();
  check("down for four minutes: that's a failed run", found.join() === "Cue: no answer (ECONNREFUSED)" && waits.join() === "60000,60000,60000,60000", { found, waits });
  found = await quietly(() => waits.length === 2 && (answers["https://trycue.space/api/health"] = health));
  check("back after two minutes: it isn't", found.length === 0 && waits.length === 2, { found, waits });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
