"use server";

import { z } from "zod";
import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { toResult } from "@/lib/to-result";
import type { ActionResult } from "@/lib/action-result";
import { decideOnLink, sendReviewCode, trustCookieName, trustCookieOptions } from "@/lib/approvals";

// The public review page's actions. No session: the link's token plus either
// this browser's trust cookie (set by the emailed button or after one right
// code) or the emailed code are the only credentials; approvals.ts checks them.

const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{24,64}$/, "This approval link doesn't work.");

export async function requestReviewCode(token: string): Promise<ActionResult<{ sentTo: string }>> {
  return toResult(() => sendReviewCode(tokenSchema.parse(token)));
}

const decisionSchema = z.object({
  token: tokenSchema,
  // Not needed when this browser is already trusted for the link.
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, "Enter the 6-digit code from the email.")
    .optional(),
  decision: z.enum(["APPROVED", "CHANGES_REQUESTED"]),
  note: z.string().trim().max(2000).optional(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
});

export async function submitReviewDecision(input: z.input<typeof decisionSchema>): Promise<ActionResult> {
  return toResult(async () => {
    const d = decisionSchema.parse(input);
    const jar = await cookies();
    const name = trustCookieName(d.token);
    const { trust, expiresAt } = await decideOnLink({
      token: d.token,
      code: d.code,
      trust: jar.get(name)?.value,
      decision: d.decision,
      note: d.note,
      expectedHash: d.hash,
    });
    // A right code: trust this browser for the rest of the link's life.
    if (trust && expiresAt) jar.set(name, trust, trustCookieOptions({ expiresAt }));
    revalidatePath(`/approve/${d.token}`);
  });
}
