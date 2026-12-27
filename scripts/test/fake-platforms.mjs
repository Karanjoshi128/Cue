// Preloaded into the app the browser tests start (after no-network.mjs):
// answers the calls Cue makes to the social platforms, so a post can be
// published from the browser without leaving this machine.
//
// A caption with [slow] in it takes 12 seconds to post, and one with
// [refused] is turned down. Connecting an account with the code "silent" gets
// no answer: Cue's own time limit has to end the call, 100 times sooner here.
// Any other code is LinkedIn's answer for one Company Page; after the code
// "no-name" it doesn't answer when asked what the Page is called.
//
// Instagram has the posts whose id starts with "here-", each with a comment,
// and none of those whose id starts with "gone-".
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
  const post = url.hostname === "graph.instagram.com" && /^\/v[\d.]+\/((here|gone)-[^/]+)/.exec(url.pathname);
  if (post) {
    if (post[2] === "here") return Response.json({ id: post[1], data: [{ id: `on-${post[1]}`, text: "Lovely", timestamp: new Date().toISOString(), username: "a.fan" }] });
    const message = `Unsupported get request. Object with ID '${post[1]}' does not exist, cannot be loaded due to missing permissions, or does not support this operation`;
    return Response.json({ error: { message, type: "IGApiException", code: 100, error_subcode: 33 } }, { status: 400 });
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
  if (body.includes("slow")) await new Promise((r) => setTimeout(r, 12_000));
  if (body.includes("refused")) return Response.json({ status: 422, message: "Turned down by the stand-in" }, { status: 422 });
  return new Response(null, { status: 201, headers: { "x-restli-id": `urn:li:share:${Date.now()}${++posted}` } });
};
