import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { createClient } from "@supabase/supabase-js";
import { after } from "next/server";
import { z } from "zod";
import { isPlatformAdminEmail } from "@/lib/platform-admin";
import { prisma } from "@/lib/prisma";
import { isSupabaseConfigured } from "@/lib/supabase/server";
import { MobileError, readJson, unauthorized } from "./http";

const DAY = 24 * 60 * 60_000;
const SESSION_MS = 60 * DAY;
const RENEW_WITHIN_MS = 30 * DAY;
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

const WINDOW_MS = 15 * 60_000;
const MAX_BUCKETS = 10_000;
const attempts = new Map<string, { count: number; until: number }>();
let sweepAt = 0;

function takeAttempt(flow: "start" | "verify", request: Request, email: string): boolean {
  const now = Date.now();
  if (now >= sweepAt) {
    for (const [key, bucket] of attempts) if (bucket.until <= now) attempts.delete(key);
    sweepAt = now + 60_000;
  }
  // Use the hop appended by the reverse proxy, rather than the client-supplied prefix.
  const forwarded = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "";
  const ip = isIP(forwarded) ? forwarded : "unknown";
  function take(key: string, limit: number) {
    let bucket = attempts.get(key);
    if (!bucket || bucket.until <= now) {
      if (!bucket && attempts.size >= MAX_BUCKETS) return false;
      bucket = { count: 0, until: now + WINDOW_MS };
      attempts.set(key, bucket);
    }
    if (bucket.count >= limit) return false;
    bucket.count += 1;
    return true;
  }
  return take(`${flow}:${ip}`, flow === "start" ? 30 : 80)
    && take(`${flow}:${ip}:${sha256(email)}`, flow === "start" ? 3 : 8);
}

function supabaseAuth() {
  // The mobile app owns its bearer session, so OTP must never set web cookies.
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  }).auth;
}

export async function startAuth(request: Request) {
  const input = z.object({ email: EMAIL }).safeParse(await readJson(request).catch(() => null));
  if (input.success && takeAttempt("start", request, input.data.email) && isSupabaseConfigured()) {
    const { email } = input.data;
    // Provider latency and errors must not distinguish an allowed address.
    after(async () => {
      if (!isPlatformAdminEmail(email)) return;
      try {
        const { error } = await supabaseAuth().signInWithOtp({ email, options: { shouldCreateUser: false } });
        if (error) console.warn("[mobile] Supabase declined an OTP request.");
      } catch {
        console.warn("[mobile] Supabase OTP request failed.");
      }
    });
  }
  return { ok: true, message: "If this email can sign in, we’ll send a code." };
}

export async function verifyCode(email: string, code: string): Promise<boolean> {
  if (!isPlatformAdminEmail(email)) return false;
  if (!isSupabaseConfigured()) return process.env.NODE_ENV !== "production" && code === "000000";
  const { data, error } = await supabaseAuth().verifyOtp({ email, token: code, type: "email" });
  return !error && data.user?.email?.toLowerCase() === email && isPlatformAdminEmail(email);
}

async function requireCode(request: Request, email: string, code: string) {
  if (!takeAttempt("verify", request, email)) {
    throw new MobileError(429, "rate_limited", "Too many attempts. Try again later.");
  }
  if (!(await verifyCode(email, code))) {
    throw new MobileError(401, "invalid_code", "That email or code is wrong or has expired. Codes last 10 minutes: ask for a new one.");
  }
}

export async function verifyAuth(request: Request) {
  const input = z.object({ email: EMAIL, code: CODE, deviceName }).parse(await readJson(request));
  await requireCode(request, input.email, input.code);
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
