// Preloaded into every test process by scripts/run-tests.mjs: only this
// machine can be reached. A suite that fakes `fetch` never gets here; anything
// it forgot to fake fails with a clear message instead of calling a real
// service (a live LinkedIn, Razorpay or Resend) from a test.
import net from "node:net";

const LOCAL = /^(localhost|127(\.\d{1,3}){3}|::1|::ffff:127(\.\d{1,3}){3}|0\.0\.0\.0)$/i;

/** The host a socket is about to connect to, or null for a local pipe. */
function hostOf(args) {
  // net.connect() passes its arguments on already normalised: [options, callback].
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  if (first && typeof first === "object") return first.path ? null : (first.host ?? "localhost");
  if (typeof first === "string" && Number.isNaN(Number(first))) return null;
  return typeof second === "string" ? second : "localhost";
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const host = hostOf(args);
  if (host !== null && !LOCAL.test(host.replace(/^\[|\]$/g, ""))) {
    const error = Object.assign(new Error(`Tests may not reach the network: ${host}`), { code: "ENETUNREACH" });
    console.error(`[no-network] blocked a connection to ${host}`);
    process.nextTick(() => this.destroy(error));
    return this;
  }
  return connect.apply(this, args);
};
