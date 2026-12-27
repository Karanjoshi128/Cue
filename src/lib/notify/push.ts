import { createSign } from "node:crypto";
import { log } from "@/lib/log";
import { prisma } from "@/lib/prisma";

export type PushPayload = {
  title: string;
  body: string;
  data: Record<string, string>;
  tag?: string;
};

export const pushDeviceSelect = { id: true, token: true, updatedAt: true } as const;
type PushDevice = { id: string; token: string; updatedAt: Date };

let loggedMissingConfig = false;
function firebaseConfig() {
  const projectId = process.env.FIREBASE_PROJECT_ID?.trim();
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim();
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n").trim();
  if (projectId && clientEmail && privateKey) return { projectId, clientEmail, privateKey };
  if (!loggedMissingConfig) {
    loggedMissingConfig = true;
    log.info("push", "Firebase is unconfigured, admin push is off");
  }
  return null;
}

type FirebaseConfig = NonNullable<ReturnType<typeof firebaseConfig>>;
const TOKEN_URL = "https://oauth2.googleapis.com/token";
let cached: { token: string; expiresAt: number } | undefined;
let pendingToken: Promise<string> | undefined;

async function fetchAccessToken(cfg: FirebaseConfig): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", typ: "JWT" });
  const claims = encode({
    iss: cfg.clientEmail,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: TOKEN_URL,
    iat,
    exp: iat + 3600,
  });
  const unsigned = `${header}.${claims}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(cfg.privateKey, "base64url");
  const result = await fetch(TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${signature}`,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!result.ok) throw new Error("FCM authentication failed.");
  const body = await result.json() as { access_token: string; expires_in: number };
  cached = { token: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
  return body.access_token;
}

async function accessToken(cfg: FirebaseConfig): Promise<string> {
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  pendingToken ??= fetchAccessToken(cfg).finally(() => { pendingToken = undefined; });
  return pendingToken;
}

/** Sends once per device. Provider responses can contain tokens, so log only the status. */
export async function sendPush(devices: PushDevice[], payload: PushPayload) {
  const cfg = firebaseConfig();
  if (!cfg || !devices.length) return { configured: Boolean(cfg), sent: 0, failed: 0 };
  const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/messages:send`;
  let auth: string;
  try {
    auth = await accessToken(cfg);
  } catch {
    log.warn("push", "FCM authentication failed");
    return { configured: true, sent: 0, failed: devices.length };
  }

  const dead: PushDevice[] = [];
  const results = await Promise.all(devices.map(async (device) => {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
        body: JSON.stringify({
          message: {
            token: device.token,
            notification: { title: payload.title, body: payload.body },
            data: payload.data,
            android: {
              priority: "HIGH",
              ttl: "86400s",
              notification: {
                channel_id: "subscriptions",
                sound: "cash_register",
                tag: payload.tag,
                color: "#6e5dff",
                notification_priority: "PRIORITY_MAX",
                visibility: "PRIVATE",
                default_vibrate_timings: true,
              },
            },
          },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) return true;
      if (response.status === 404 || /"errorCode"\s*:\s*"UNREGISTERED"/.test(await response.text())) {
        dead.push(device);
      } else {
        log.warn("push", "FCM rejected the message", { status: response.status });
      }
    } catch {
      log.warn("push", "FCM request failed");
    }
    return false;
  }));

  if (dead.length) {
    // A reinstall can register the token again while the FCM call is in flight.
    await prisma.adminDevice.deleteMany({ where: { OR: dead } })
      .catch(() => log.warn("push", "could not remove unregistered devices"));
  }
  const sent = results.filter(Boolean).length;
  return { configured: true, sent, failed: results.length - sent };
}
