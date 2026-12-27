// Preloaded into the app the browser tests start (after no-network.mjs):
// answers the calls Cue makes to the social platforms, so a post can be
// published from the browser without leaving this machine.
//
// A caption with [slow] in it takes a few seconds to post, and one with
// [refused] is turned down. Connecting an account with the code "silent" gets
// no answer: Cue's own time limit has to end the call, 100 times sooner here.
// Any other code is LinkedIn's answer for one Company Page; after the code
// "no-name" it doesn't answer when asked what the Page is called.
const realFetch = globalThis.fetch;
const realLimit = AbortSignal.timeout;
const limits = new WeakMap(); // signal → its milliseconds
let posted = 0;

AbortSignal.timeout = function timeout(ms) {
  const signal = realLimit.call(AbortSignal, ms);
  limits.set(signal, ms);
  return signal;
};
const silence = (signal) =>
  new Promise((_, reject) => {
    const ms = signal && limits.get(signal);
    if (ms) setTimeout(() => reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms / 100);
  });

globalThis.fetch = async function fetch(input, init) {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (init?.body instanceof URLSearchParams && init.body.get("code") === "silent") return silence(init.signal);
  if (url.href === "https://www.linkedin.com/oauth/v2/accessToken" && init.body.has("code")) {
    return Response.json({ access_token: init.body.get("code"), expires_in: 5_184_000 });
  }
  if (url.hostname !== "api.linkedin.com") return realFetch(input, init);
  if (url.pathname === "/rest/organizationAcls") {
    return Response.json({ elements: [{ role: "ADMINISTRATOR", organization: "urn:li:organization:2414183" }] });
  }
  if (url.pathname.startsWith("/rest/organizations")) {
    if (init.headers.Authorization === "Bearer no-name") return silence(init.signal);
    return Response.json({ localizedName: "Atlas Fitness Club" });
  }
  if (url.pathname !== "/rest/posts") return Response.json({ message: `No stand-in for ${url.pathname}` }, { status: 404 });
  const body = String(init?.body ?? "");
  if (body.includes("slow")) await new Promise((r) => setTimeout(r, 4000));
  if (body.includes("refused")) return Response.json({ status: 422, message: "Turned down by the stand-in" }, { status: 422 });
  return new Response(null, { status: 201, headers: { "x-restli-id": `urn:li:share:${Date.now()}${++posted}` } });
};
