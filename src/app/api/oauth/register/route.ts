import { enforceLimit } from "@/lib/api";
import { NO_STORE, oauthErrorResponse, registerClient } from "@/lib/connector/oauth";
import { clientIp, takeLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/** Dynamic client registration (RFC 7591): how Claude and ChatGPT introduce themselves. */
export async function POST(req: Request) {
  try {
    enforceLimit(takeLimit("oauth-register", clientIp(req.headers)));
    const body = await req.json().catch(() => null);
    return Response.json(await registerClient(body), { status: 201, headers: NO_STORE });
  } catch (e) {
    return oauthErrorResponse(e);
  }
}
