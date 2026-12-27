// cue-watch: emails the platform admins when something on Cue's server stops,
// once a day while it stays that way, and when it works again.
//
// A systemd timer runs it every 5 minutes as user cue (10-watch.sh). It uses
// nothing but Node, because it has to work when Cue doesn't. If this whole
// server is down, .github/workflows/watch.yml notices from outside.
// What to do about each email: docs/oracle-vm-runbook.md, "Alerts".
//
//   sudo -u cue node /usr/local/lib/cue-watch.mjs --look    what is wrong now; sends no email
//   sudo -u cue node /usr/local/lib/cue-watch.mjs --test    sends a test email
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readFile, rename, statfs, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const SITE = "https://trycue.space";
const ENV_FILE = "/srv/cue/shared/.env";
/** What it remembers: in memory, which works on a full disk, and on disk, for after a restart of the server. */
const STATE_FILES = [process.env.RUNTIME_DIRECTORY ?? "/run/cue-watch", process.env.STATE_DIRECTORY ?? "/var/lib/cue-watch"].map((dir) => `${dir}/state.json`);
const RUNBOOK = "https://github.com/Karanjoshi128/Cue/blob/main/docs/oracle-vm-runbook.md#alerts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const CHECK_EVERY = 5 * MINUTE;
/** Checks in a row before anyone is told: a restart or a deploy is over by then. */
const TELL_AFTER = 2;
/**
 * Checks in a row without it before it counts as fixed. Four times as many
 * each time it comes back within a day, so one that comes and goes becomes one
 * long story instead of an email every half hour.
 */
const FIXED_AFTER = 3;
/** This long without a check means the server was off. The update reboot at night takes two minutes. */
const OFF_AFTER = 20 * MINUTE;
/**
 * The brake, for a day on which everything comes and goes: this many emails in
 * 24 hours go out at once, and after those one every few hours. Resend sends
 * 100 a day for all of Cue, sign-in codes included, and counts every recipient.
 */
const SOON = 8;
const THEN_EVERY = 3 * HOUR;

const SERVICES = {
  caddy: ["Web server (caddy)", "Nobody can open Cue."],
  "cue-auth": ["Sign-in server (cue-auth)", "Nobody can sign in, and people who are signed in can't use Cue until it's back. They stay signed in."],
  "postgresql@17-main": ["Database (Postgres)", "Cue can't do anything without it."],
  garage: ["Media storage (garage)", "Uploaded pictures and videos don't open, and new uploads go to R2."],
  "pm2-cue": ["App manager (pm2-cue)", "Cue won't start by itself when it stops."],
};

/** `full`: from how much on it is told. */
const DISKS = {
  "/": { name: "System disk", full: 0.85, detail: "When it is full, the database stops." },
  // Below 15 GB free (85% of this one) Cue stops using it, see DISK_MIN_FREE_BYTES in src/lib/storage.ts. This comes before that.
  "/srv/garage": { name: "Media disk", full: 0.8, detail: "Once less than 15 GB is free, new uploads go to R2." },
};

/** What nobody has seen yet: the start of what it remembers. */
export const NOTHING_YET = { checkedAt: 0, mails: [], refusedAt: 0, off: null, problems: {}, fixed: {} };

/** The world around it, which the tests replace. */
const real = {
  site: SITE,
  fetch,
  lookup,
  statfs,
  /** Resolves to what the command printed, also when it says no. */
  run: (command, args) => new Promise((done) => execFile(command, args, { timeout: 10_000 }, (_error, stdout) => done(stdout))),
  /** What the last check remembered, from the newer file. A file that is gone or broken doesn't count. */
  async load() {
    const states = await Promise.all(STATE_FILES.map((file) => readFile(file, "utf8").then(JSON.parse).catch(() => null)));
    const [newest] = states.filter((s) => s?.checkedAt && s.problems).sort((a, b) => b.checkedAt - a.checkedAt);
    return { ...NOTHING_YET, ...newest };
  },
  /** One of the two files is enough. */
  async save(state) {
    const saved = await Promise.allSettled(
      STATE_FILES.map((file) => writeFile(`${file}.new`, JSON.stringify(state, null, 2)).then(() => rename(`${file}.new`, file))),
    );
    if (saved.every((s) => s.status === "rejected")) throw new Error(`It can't save what it knows: ${saved[0].reason.message}`);
  },
};

// ------------------------------------------------------------- what is wrong

/** Why `url` isn't fine, or null. */
async function troubleWith(url, on) {
  try {
    const answer = await on.fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
    await answer.arrayBuffer();
    return answer.status === 200 ? null : `It answered with error ${answer.status}.`;
  } catch (e) {
    return `No answer (${e.cause?.code ?? e.name}).`;
  }
}

function jobProblem(job) {
  const problem = { failed: "failed", never: "has never run" }[job.state] ?? "stopped";
  // Not for one that keeps running and failing: it would change the email at every try.
  const last = job.state === "late" ? `Last run: ${when(job.lastRunAt)}.` : "";
  return {
    key: `job:${job.name}`,
    name: job.label,
    problem,
    detail: [last, job.error].filter(Boolean).join(" "),
    help:
      job.name === "backup"
        ? "run `sudo cue-backup` on the server. It says what goes wrong."
        : `\`systemctl status cue-cron-${job.name}.timer\` says if it is switched on, \`journalctl -u cue-cron-${job.name} -n 30\` what it answered.`,
    // After an outage every job is late, so a late one has the time for its next run first.
    tellAfter: TELL_AFTER + (job.state === "late" ? Math.ceil(Math.min(job.everyMs, HOUR) / CHECK_EVERY) : 0),
  };
}

const askCue = (env, on, init) =>
  on.fetch(`${on.site}/api/cron/watch`, {
    ...init,
    headers: { Authorization: `Bearer ${env.CRON_SECRET}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(15_000),
  }).then((answer) => {
    if (answer.status !== 200) throw new Error(`error ${answer.status}`);
    return answer.json();
  });

/** Everything that is wrong at this moment: { key, name, problem, detail, help }. Changes nothing. */
export async function look(env, on = real) {
  const units = Object.keys(SERVICES);
  const [states, app, signIn, address, ...disks] = await Promise.all([
    on.run("systemctl", ["is-active", ...units]),
    troubleWith(`${on.site}/api/health`, on),
    troubleWith(`${on.site}/auth/v1/health`, on),
    on.lookup(new URL(on.site).hostname).then((a) => a.address, () => "nothing"),
    ...Object.keys(DISKS).map((disk) => on.statfs(disk).then((s) => 1 - s.bavail / s.blocks, () => null)),
  ]);

  const found = [];
  // One line per unit, in the order asked. "reloading" is a healthy moment;
  // "activating" is one that keeps crashing, if it lasts for two checks.
  const lines = states.trim().split(/\s+/);
  units.forEach((unit, i) => {
    if (["active", "reloading"].includes(lines[i])) return;
    const [name, detail] = SERVICES[unit];
    found.push({
      key: `service:${unit}`, name, problem: `stopped (${lines[i] || "unknown"})`, detail,
      help: `\`sudo systemctl status ${unit}\` says why. \`sudo systemctl restart ${unit}\` starts it again.`,
    });
  });
  if (app) {
    found.push({
      key: "app", name: "Cue", problem: "doesn't answer", detail: app,
      help: "`sudo systemctl restart pm2-cue` starts it again. If it began with a deploy, `sudo cue-deploy rollback` puts back the version before it.",
    });
  }
  if (signIn) {
    found.push({
      key: "sign-in", name: "Sign-in", problem: "doesn't answer", detail: signIn,
      help: "`journalctl -u cue-auth -n 50` says why. `sudo systemctl restart cue-auth` starts it again.",
    });
  }
  if (!/^(127\.|::1$)/.test(address)) {
    found.push({
      key: "hosts", name: "Cue's own way to sign-in", problem: "goes through the internet",
      detail: `${new URL(on.site).hostname} is ${address} on the server. The sign-in server then takes everybody for one visitor, and signs people out.`,
      help: "put `127.0.0.1 trycue.space www.trycue.space` back in /etc/hosts.",
    });
  }
  Object.entries(DISKS).forEach(([disk, { name, full, detail }], i) => {
    const used = disks[i];
    if (used === null || used < full) return;
    found.push({
      key: `disk:${disk}`, name, problem: `${Math.floor(used * 100)}% full`, detail,
      help: `\`sudo du -xh ${disk} --max-depth=3 | sort -h | tail -20\` says what takes the room.`,
    });
  });

  // Cue knows how its scheduled jobs are doing.
  if (!app) {
    try {
      found.push(...(await askCue(env, on)).jobs.map(jobProblem));
    } catch (e) {
      found.push({
        key: "jobs", name: "The list of scheduled jobs", problem: "can't be read", detail: `/api/cron/watch: ${e.message}.`,
        help: "look at Admin > System, and at Cue's log: `sudo -u cue PM2_HOME=/srv/cue/.pm2 pm2 logs --lines 50 --nostream`.",
      });
    }
  }
  return found;
}

// ------------------------------------------------------------ who to tell what

/** It lasted, so somebody has to hear of it. */
const lasted = (p) => p.seen >= (p.tellAfter ?? TELL_AFTER);

/**
 * What to email after this check, or null, and what to remember. `after` takes
 * the error that kept the email from going out, or null: what nobody was told
 * yet is told at the next check.
 */
export function decide(state, found, now) {
  // Without an answer from Cue nobody knows how its jobs are: they stay as they were.
  const jobsUnknown = found.some((p) => p.key === "app" || p.key === "jobs");
  const problems = {};
  for (const [key, was] of Object.entries(state.problems)) {
    const still = found.find((p) => p.key === key);
    if (still) problems[key] = { ...was, ...still, seen: was.seen + 1, gone: 0 };
    else if (jobsUnknown && (key === "jobs" || key.startsWith("job:"))) problems[key] = was;
    else if (lasted(was)) problems[key] = { ...was, gone: was.gone + 1 };
    // Any other was a restart, and is forgotten.
  }
  const lately = Object.fromEntries(Object.entries(state.fixed).filter(([, was]) => now - was.at < DAY));
  for (const p of found) {
    const fixedAfter = lately[p.key] ? Math.min(4 * lately[p.key].after, DAY / CHECK_EVERY) : FIXED_AFTER;
    problems[p.key] ??= { ...p, since: now, seen: 1, gone: 0, told: false, fixedAfter };
  }

  const all = Object.values(problems);
  const fixed = all.filter((p) => p.gone >= p.fixedAfter);
  const open = all.filter((p) => p.gone === 0 && lasted(p));
  const fresh = open.filter((p) => !p.told);
  const brief = all.filter((p) => p.gone === 0 && !lasted(p));
  const off = state.off ?? (state.checkedAt && now - state.checkedAt > OFF_AFTER ? { from: state.checkedAt, to: now } : null);

  const mails = state.mails.filter((sent) => now - sent < DAY);
  const news = fresh.length || fixed.length || off || (open.length && !mails.length);
  const held = Boolean(news) && mails.length >= SOON && now - mails.at(-1) < THEN_EVERY;
  const mail = news && !held ? write({ fresh, open, fixed, brief, off, now, nth: mails.length + 1 }) : null;

  return {
    mail,
    held,
    after(error) {
      const told = mail && !error;
      for (const p of told ? fixed : []) {
        delete problems[p.key];
        lately[p.key] = { at: now, after: p.fixedAfter };
      }
      for (const p of told ? fresh : []) problems[p.key].told = true;
      return {
        checkedAt: now,
        mails: told ? [...mails, now] : state.mails,
        refusedAt: error?.refused ? now : state.refusedAt,
        off: told ? null : off,
        problems,
        fixed: lately,
      };
    },
  };
}

function when(time) {
  const parts = { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  return `${new Intl.DateTimeFormat("en-GB", parts).format(new Date(time))} IST`;
}

function howLong(ms) {
  const [n, unit] = ms >= 2 * DAY ? [ms / DAY, "day"] : ms >= 2 * HOUR ? [ms / HOUR, "hour"] : [ms / MINUTE, "minute"];
  return `${Math.floor(n)} ${unit}${Math.floor(n) === 1 ? "" : "s"}`;
}

const names = (problems) => problems.map((p) => p.name).join(", ");

function write({ fresh, open, fixed, brief, off, now, nth }) {
  const subject =
    fresh.length === 1 ? `Cue alert: ${fresh[0].name} ${fresh[0].problem}`
    : fresh.length ? `Cue alert: ${fresh.length} problems (${names(fresh)})`
    : off ? `Cue alert: the server was off for ${howLong(off.to - off.from)}`
    : fixed.length ? `Cue: works again (${names(fixed)})`
    : `Cue reminder: not fixed for ${howLong(now - Math.min(...open.map((p) => p.since)))} (${names(open)})`;
  const text = [];
  if (off) {
    text.push(
      `No checks ran from ${when(off.from)} to ${when(off.to)}.`,
      "The server was off or stuck, or someone had stopped the watcher (cue-watch.timer).", "",
    );
  }
  for (const p of [...fresh, ...open.filter((p) => !fresh.includes(p))]) {
    text.push(`${p.name} ${p.problem}`, `Since ${when(p.since)}. ${p.detail}`.trimEnd(), `What to do: ${p.help}`, "");
  }
  for (const p of fixed) text.push(`Works again: ${p.name} (${p.problem} from ${when(p.since)}).`, "");
  if (brief.length) {
    text.push(`Not working at this check, maybe only for a moment: ${names(brief)}.`, "You get another email if it lasts.", "");
  } else if (!open.length) {
    text.push(fixed.length ? "Nothing else is wrong." : "Nothing is wrong now.", "");
  }
  if (nth >= SOON) {
    text.push(`This is email number ${nth} in 24 hours. The next one comes in ${howLong(THEN_EVERY)} at the earliest, so that sign-in codes can still be sent.`, "");
  }
  text.push(
    `Jobs, disks and database: ${SITE}/admin/system`,
    `What each alert means: ${RUNBOOK}`, "",
    "You get one email when something stops, one a day while it stays that way, and one when it works again.",
  );
  return { subject, text: text.join("\n") };
}

/** Sends one email to the platform admins; throws when it can't. `refusedAt` is when Resend last refused one. */
export async function send(env, mail, refusedAt, on = real) {
  const to = (env.PLATFORM_ADMIN_EMAILS ?? "").split(",").map((e) => e.trim()).filter(Boolean);
  if (!env.RESEND_API_KEY || !to.length) throw new Error("RESEND_API_KEY or PLATFORM_ADMIN_EMAILS isn't set.");
  const body = JSON.stringify({ from: env.ALERTS_FROM || "Cue <alerts@trycue.space>", to, ...mail });
  const answer = await on.fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
      // Resend sends one email for each key: one that did go out, but whose
      // answer got lost, doesn't arrive twice. After a refusal the key is a new
      // one, because Resend doesn't say whether it remembers those as well.
      "Idempotency-Key": `cue-watch/${createHash("sha256").update(`${refusedAt} ${body}`).digest("hex")}`,
    },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  if (answer.ok) return;
  const why = (await answer.text()).slice(0, 200);
  throw Object.assign(new Error(`Resend answered ${answer.status}: ${why}`), { refused: true });
}

// ------------------------------------------------------------------- one check

/** Returns what happened, in one line for the log. */
export async function check(env, now = Date.now(), on = real) {
  const state = await on.load();
  const found = await look(env, on);
  const { mail, held, after } = decide(state, found, now);
  let error = null;
  if (mail) {
    // What it can't remember it would send again at every check, so it saves before it sends too.
    await on.save(state);
    await send(env, mail, state.refusedAt, on).catch((e) => (error = e));
  }
  await on.save(after(error));

  // Last, for Admin > System and the look from outside: a check that broke off
  // before this counts as none. While Cue is down it can't be told.
  const report = { problems: found.length, undelivered: error?.message ?? null };
  const unheard = await askCue(env, on, { method: "POST", body: JSON.stringify(report) }).then(() => "", (e) => ` | Cue doesn't know: ${e.message}`);
  const did =
    held ? "held back: too many emails in 24 hours"
    : !mail ? "nothing to send"
    : error ? `COULDN'T SEND "${mail.subject}": ${error.message}`
    : `sent "${mail.subject}"`;
  return `${found.length ? found.map((p) => `${p.name} ${p.problem}`).join("; ") : "all fine"} | ${did}${unheard}`;
}

async function main(flag) {
  process.loadEnvFile(ENV_FILE);
  const { env } = process;
  if (flag === "--test") {
    const text = `This is a test, sent ${when(Date.now())}. Nothing is wrong: alerts from Cue's server reach you.`;
    await send(env, { subject: "Cue: test alert", text }, Date.now());
    return console.log("sent");
  }
  if (flag === "--look") {
    const found = await look(env);
    return console.log(found.length ? found.map((p) => `${p.name} ${p.problem}. ${p.detail}\n  ${p.help}`).join("\n") : "all fine");
  }
  if (flag) throw new Error(`Unknown option ${flag}. There is --look and --test.`);
  console.log(await check(env));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv[2]);
