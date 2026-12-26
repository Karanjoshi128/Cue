// Preloaded into the app the browser tests start (after no-network.mjs):
// answers the calls Cue makes to the social platforms, so a post can be
// published from the browser without leaving this machine.
//
// A caption with [slow] in it takes a few seconds to post, and one with
// [refused] is turned down.
const realFetch = globalThis.fetch;
let posted = 0;

globalThis.fetch = async function fetch(input, init) {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname !== "api.linkedin.com") return realFetch(input, init);
  if (url.pathname !== "/rest/posts") return Response.json({ message: `No stand-in for ${url.pathname}` }, { status: 404 });
  const body = String(init?.body ?? "");
  if (body.includes("slow")) await new Promise((r) => setTimeout(r, 4000));
  if (body.includes("refused")) return Response.json({ status: 422, message: "Turned down by the stand-in" }, { status: 422 });
  return new Response(null, { status: 201, headers: { "x-restli-id": `urn:li:share:${Date.now()}${++posted}` } });
};
