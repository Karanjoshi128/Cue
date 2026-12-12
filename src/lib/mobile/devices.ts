import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { pushDeviceSelect, sendPush } from "@/lib/notify/push";
import { deviceName, type MobileSession } from "./auth";
import { notFound, readJson } from "./http";

const tokenField = z.string().trim().min(1).max(4096);
const tokenSchema = z.object({ token: tokenField });
const deviceFields = { id: true, platform: true, deviceName: true, notifySubscriptions: true, lastSeenAt: true } as const;

export async function registerDevice(request: Request, session: MobileSession) {
  const { token, platform, deviceName: name, notifySubscriptions } = tokenSchema.extend({
    platform: z.literal("android"),
    deviceName: deviceName.optional(),
    notifySubscriptions: z.boolean().optional(),
  }).parse(await readJson(request));
  const values = {
    sessionId: session.id,
    email: session.email,
    platform,
    deviceName: name ?? session.deviceName,
    lastSeenAt: new Date(),
  };
  // A phone can sign out and back in with the same token. Leave its saved preference
  // alone on repeat registration when the app doesn't send a new preference.
  return prisma.adminDevice.upsert({
    where: { token },
    create: { token, ...values, notifySubscriptions },
    update: { ...values, notifySubscriptions },
    select: deviceFields,
  });
}

export async function updateDevice(request: Request, session: MobileSession) {
  const { token, notifySubscriptions } = tokenSchema.extend({ notifySubscriptions: z.boolean() })
    .parse(await readJson(request));
  const [device] = await prisma.adminDevice.updateManyAndReturn({
    where: { token, sessionId: session.id },
    data: { notifySubscriptions, lastSeenAt: new Date() },
    select: deviceFields,
  });
  if (!device) throw notFound();
  return device;
}

export async function deleteDevice(request: Request, session: MobileSession) {
  const { token } = tokenSchema.parse(await readJson(request));
  await prisma.adminDevice.deleteMany({ where: { token, sessionId: session.id } });
  return { ok: true };
}

export async function testDevice(request: Request, session: MobileSession) {
  const { token } = tokenSchema.parse(await readJson(request));
  const device = await prisma.adminDevice.findFirst({
    where: { token, sessionId: session.id },
    select: pushDeviceSelect,
  });
  if (!device) throw notFound();
  const result = await sendPush([device], {
    title: "Cue Admin test notification",
    body: "Subscription notifications can reach this phone.",
    data: { type: "test" },
  });
  return { ...result, ok: result.sent > 0 };
}
