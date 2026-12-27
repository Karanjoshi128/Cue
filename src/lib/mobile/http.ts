import { z } from "zod";
import { log } from "@/lib/log";

export class MobileError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers?: Record<string, string>,
  ) {
    super(message);
    this.name = "MobileError";
  }
}

export const unauthorized = () => new MobileError(401, "unauthorized", "Sign in to continue.");
export const notFound = () => new MobileError(404, "not_found", "Not found.");

export function json(data: unknown, status = 200, headers?: Record<string, string>) {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store", ...headers } });
}

export function errorResponse(error: unknown) {
  if (error instanceof z.ZodError) {
    return json({ error: "invalid", message: error.issues[0]?.message ?? "Invalid input." }, 422);
  }
  if (error instanceof MobileError) {
    return json({ error: error.code, message: error.message }, error.status, error.headers);
  }
  if (error && typeof error === "object" && "digest" in error && error.digest === "NEXT_HTTP_ERROR_FALLBACK;404") {
    return errorResponse(notFound());
  }
  log.error("mobile", "request failed");
  return json({ error: "unavailable", message: "Something went wrong. Try again." }, 500);
}

export async function readJson(request: Request): Promise<unknown> {
  const raw = await request.text();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new MobileError(400, "bad_json", "Send a valid JSON body.");
  }
}
