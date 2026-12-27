import type { Instrumentation } from "next";
import { log } from "@/lib/log";

/** Next runs this once, before it answers anything. An error in here would keep Cue from starting. */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NODE_ENV === "production") {
    try {
      wrapConsole(await import("node:util"));
      const { startResponseTimes } = await import("@/lib/response-times");
      startResponseTimes();
    } catch (err) {
      log.error("start", "not everything could be started", { err });
    }
  }
}

/** "Sign in to continue." and the like: what Cue told the visitor, not a fault. */
const isAnswer = (err: unknown): err is Error & { status: number } =>
  err instanceof Error && err.name === "ApiError" && (err as Error & { status: number }).status < 500;

/** Makes one line like those of log out of whatever Next, Prisma and other packages print. */
function wrapConsole({ format, stripVTControlCharacters }: typeof import("node:util")) {
  for (const method of ["log", "info", "warn", "error"] as const) {
    const print = console[method];
    console[method] = (...args: unknown[]) => {
      if (typeof args[0] === "string" && args[0].startsWith('{"time":')) return print(args[0]);
      const level = method === "log" ? "info" : method;
      try {
        const err = args.find((arg) => arg instanceof Error);
        if (isAnswer(err)) return; // onRequestError logs it
        const text = stripVTControlCharacters(format(...args.filter((arg) => arg !== err))).trim().replace(/^⨯\s*/, "");
        // Prisma prints its errors with console.log.
        if (text || err) log[text.startsWith("prisma:error") ? "error" : level]("console", text || err!.message, { err });
      } catch {
        // Whoever prints something must never fail because of it.
        log[level]("console", "something was printed that can't be written");
      }
    };
  }
}

/** Next prints these errors too, but not which page or route they are from. The headers hold the session, so they stay out. */
export const onRequestError: Instrumentation.onRequestError = (err, request, context) => {
  const path = request.path.split("?", 1)[0];
  if (isAnswer(err)) return log.info("request", "refused", { method: request.method, path, status: err.status, answer: err.message });
  log.error("request", "unhandled error", {
    method: request.method,
    route: context.routePath,
    path,
    routeType: context.routeType,
    renderSource: context.renderSource,
    err,
  });
};
