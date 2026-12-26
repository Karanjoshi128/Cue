/*
 * Looks at Cue from outside its server, for when that server is down as a
 * whole and can't send an email itself. .github/workflows/watch.yml runs this
 * on a schedule, and a failed run makes GitHub email the repository's owner.
 * What goes on inside the server is up to ops/oracle-vm/cue-watch.mjs; this
 * only checks that it still runs.
 *
 *   CRON_SECRET=... node scripts/watch-from-outside.mjs
 *
 * What to do when it fails: docs/oracle-vm-runbook.md, "Alerts".
 */
import tls from "node:tls";
import { pathToFileURL } from "node:url";

const TRIES = 5;
const BETWEEN_TRIES = 60_000;
/** Caddy renews a certificate when a third of its life is left (30 of 90 days, 15 of 45), so this few left means it can't. */
const CERTIFICATE_DAYS = 10;

const real = {
  site: "https://trycue.space",
  media: "https://files.trycue.space",
  fetch,
  /** How many days the certificate of `host` is still good for. */
  daysLeft: (host) =>
    new Promise((done, fail) => {
      const socket = tls.connect({ host, port: 443, servername: host, timeout: 20_000 }, () => {
        done((Date.parse(socket.getPeerCertificate().valid_to) - Date.now()) / 86_400_000);
        socket.end();
      });
      socket.on("timeout", () => socket.destroy(new Error("no answer")));
      socket.on("error", fail);
    }),
};

/** What is wrong, seen from here: one line for each thing. */
export async function look(secret, on = real) {
  const ask = async (name, url, isFine, headers) => {
    try {
      const answer = await on.fetch(url, { redirect: "manual", headers, signal: AbortSignal.timeout(20_000) });
      const wrong = await isFine(answer);
      return wrong ? `${name}: ${wrong}` : null;
    } catch (e) {
      return `${name}: no answer (${e.cause?.code ?? e.name})`;
    }
  };
  const ok = async (answer) => (answer.status === 200 ? null : `error ${answer.status}`);
  const certificate = async (url) => {
    const host = new URL(url).hostname;
    try {
      const days = Math.floor(await on.daysLeft(host));
      return days >= CERTIFICATE_DAYS ? null : `Certificate of ${host}: good for only ${days} more days`;
    } catch (e) {
      return `Certificate of ${host}: ${e.code ?? e.message}`;
    }
  };
  const found = await Promise.all([
    ask("Cue", `${on.site}/api/health`, ok),
    ask("Login page", `${on.site}/login`, ok),
    ask("Sign-in server", `${on.site}/auth/v1/health`, ok),
    // Its front door is a 404: any answer of its own will do.
    ask("Media storage", `${on.media}/`, async (answer) => (answer.status < 500 ? null : `error ${answer.status}`)),
    ask(
      "The watcher on the server",
      `${on.site}/api/cron/watch`,
      async (answer) => {
        if (answer.status !== 200) return `error ${answer.status}`;
        const { state } = await answer.json();
        return state === "running" ? null : `its state is "${state}", see Admin > System`;
      },
      { Authorization: `Bearer ${secret}` },
    ),
    certificate(on.site),
    certificate(on.media),
  ]);
  return found.filter(Boolean);
}

/** A restart or a deploy is no reason to wake anyone: only what is wrong for minutes counts. */
export async function lookAgain(secret, on = real, wait = (ms) => new Promise((done) => setTimeout(done, ms))) {
  for (let left = TRIES - 1; ; left--) {
    const found = await look(secret, on);
    if (!found.length || !left) return found;
    console.log(`${found.join("\n")}\nTrying again in a minute.\n`);
    await wait(BETWEEN_TRIES);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const found = await lookAgain(process.env.CRON_SECRET);
  for (const problem of found) console.log(`::error::${problem}`);
  console.log(found.length ? 'What to do: docs/oracle-vm-runbook.md, "Alerts".' : "Cue is up.");
  process.exitCode = found.length ? 1 : 0;
}
