import { createHash, randomBytes } from "node:crypto";
import { createClient, isAuthRetryableFetchError } from "@supabase/supabase-js";
import { after } from "next/server";
import { z } from "zod";
import { log } from "@/lib/log";
import { isPlatformAdminEmail } from "@/lib/platform-admin";
import { prisma } from "@/lib/prisma";
import { clientIp, takeLimit } from "@/lib/rate-limit";
import { authFetch, isSupabaseConfigured } from "@/lib/supabase/server";
import { MobileError, readJson, unauthorized } from "./http";

const DAY = 24 * 60 * 60_000;
const SESSION_MS = 60 * DAY;
const RENEW_WITHIN_MS = 30 * DAY;
/** How long it takes to refuse a sign-in, and what the sign-in service gets of it. */
const REFUSAL_MS = 4_000;
const VERIFY_MS = 3_000;
const EMAIL = z.string().trim().max(254).email().toLowerCase();
const CODE = z.string().trim().regex(/^\d{6}$/, "Enter the six-digit code.");
export const deviceName = z.string().trim().min(1).max(100);

const sessionFields = {
  id: true,
  email: true,
  deviceName: true,
  userAgent: true,
  createdAt: true,
  lastUsedAt: true,
  expiresAt: true,
  verifiedAt: true,
} as const;

export type MobileSession = NonNullable<Awaited<ReturnType<typeof authenticate>>>;

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

async function newSession(email: string, name: string, request: Request) {
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_MS);
  await prisma.mobileSession.create({
    data: {
      tokenHash: sha256(token),
      email,
      deviceName: name,
      userAgent: request.headers.get("user-agent")?.slice(0, 300),
      expiresAt,
      verifiedAt: now,
    },
    select: { id: true },
  });
  return { token, expiresAt, email };
}

export async function authenticate(request: Request) {
  const token = request.headers.get("authorization")?.match(/^Bearer ([\w-]{43})$/i)?.[1];
  if (!token) return null;
  const session = await prisma.mobileSession.findUnique({
    where: { tokenHash: sha256(token) },
    select: { id: true, email: true, expiresAt: true },
  });
  if (!session || !isPlatformAdminEmail(session.email)) return null;

  const now = new Date();
  const renewBefore = new Date(now.getTime() + RENEW_WITHIN_MS);
  const where = { id: session.id, expiresAt: { gt: now } };
  if (session.expiresAt < renewBefore) {
    const [renewed] = await prisma.mobileSession.updateManyAndReturn({
      where: { ...where, expiresAt: { gt: now, lt: renewBefore } },
      data: { lastUsedAt: now, expiresAt: new Date(now.getTime() + SESSION_MS) },
      select: sessionFields,
    });
    if (renewed) return renewed;
  }
  const [used] = await prisma.mobileSession.updateManyAndReturn({
    where,
    data: { lastUsedAt: now },
    select: sessionFields,
  });
  return used ?? null;
}

export async function listSessions(session: MobileSession) {
  const rows = await prisma.mobileSession.findMany({
    where: { email: session.email, expiresAt: { gt: new Date() } },
    orderBy: { lastUsedAt: "desc" },
    select: sessionFields,
  });
  return { sessions: rows.map((row) => ({ ...row, current: row.id === session.id })) };
}

export async function logout(session: MobileSession) {
  await prisma.mobileSession.deleteMany({ where: { id: session.id } });
  return { ok: true };
}

export async function signOutOthers(session: MobileSession) {
  const { count } = await prisma.mobileSession.deleteMany({
    where: { email: session.email, id: { not: session.id } },
  });
  return { ok: true, count };
}

/** 0, or how many seconds this visitor, or this visitor with this email, has to wait. */
function takeAttempt(flow: "start" | "verify", request: Request, email: string): number {
  const ip = clientIp(request.headers);
  return takeLimit(`mobile-${flow}`, ip) || takeLimit(`mobile-${flow}-email`, `${ip}:${sha256(email)}`);
}

function supabaseAuth(limitMs: number) {
  // The mobile app owns its bearer session, so OTP must never set web cookies.
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: authFetch(limitMs) },
  }).auth;
}

export async function startAuth(request: Request) {
  const input = z.object({ email: EMAIL }).safeParse(await readJson(request).catch(() => null));
  if (input.success && !takeAttempt("start", request, input.data.email) && isSupabaseConfigured()) {
    const { email } = input.data;
    // Provider latency and errors must not distinguish an allowed address.
    after(async () => {
      if (!isPlatformAdminEmail(email)) return;
      try {
        // Longer than on the web: the answer comes after the email has been sent.
        const { error } = await supabaseAuth(15_000).signInWithOtp({ email, options: { shouldCreateUser: false } });
        if (error) log.warn("mobile", "Supabase declined an OTP request");
      } catch {
        log.warn("mobile", "Supabase OTP request failed");
      }
    });
  }
  return { ok: true, message: "If this email can sign in, we’ll send a code." };
}

export async function verifyCode(email: string, code: string): Promise<boolean> {
  if (!isPlatformAdminEmail(email)) return false;
  if (!isSupabaseConfigured()) return process.env.NODE_ENV !== "production" && code === "000000";
  const { data, error } = await supabaseAuth(VERIFY_MS).verifyOtp({ email, token: code, type: "email" });
  if (isAuthRetryableFetchError(error)) {
    throw new MobileError(503, "unavailable", "We can't reach the sign-in service. Try again in a minute.");
  }
  return !error && data.user?.email?.toLowerCase() === email && isPlatformAdminEmail(email);
}

async function requireCode(request: Request, email: string, code: string) {
  const wait = takeAttempt("verify", request, email);
  if (wait) {
    throw new MobileError(429, "rate_limited", `Too many attempts. Try again in ${Math.ceil(wait / 60)} min.`, {
      "Retry-After": String(wait),
    });
  }
  if (!(await verifyCode(email, code))) {
    throw new MobileError(401, "invalid_code", "That email or code is wrong or has expired. Codes last 10 minutes: ask for a new one.");
  }
}

export async function verifyAuth(request: Request) {
  const input = z.object({ email: EMAIL, code: CODE, deviceName }).parse(await readJson(request));
  const refusedAt = Date.now() + REFUSAL_MS;
  // Only an admin's code is ever sent to the sign-in service. A refusal must
  // not tell a stranger that the address is an admin's: a wrong code and no
  // answer read the same, and take as long as any other address.
  await requireCode(request, input.email, input.code).catch(async (e) => {
    if (!(e instanceof MobileError) || (e.code !== "invalid_code" && e.code !== "unavailable")) throw e;
    await new Promise((done) => setTimeout(done, refusedAt - Date.now()));
    throw new MobileError(
      401,
      "invalid_code",
      "That email or code is wrong or has expired, or the sign-in service isn't answering. Codes last 10 minutes: ask for a new one.",
    );
  });
  return newSession(input.email, input.deviceName, request);
}

export async function reverifyAuth(request: Request, session: MobileSession) {
  const { code } = z.object({ code: CODE }).parse(await readJson(request));
  await requireCode(request, session.email, code);
  const verifiedAt = new Date();
  const { count } = await prisma.mobileSession.updateMany({
    where: { id: session.id, expiresAt: { gt: verifiedAt } },
    data: { verifiedAt },
  });
  if (!count) throw unauthorized();
  return { verifiedAt };
}
