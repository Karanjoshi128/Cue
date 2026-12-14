"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { toResult } from "@/lib/to-result";
import type { ActionResult } from "@/lib/action-result";
import { decideWithCode, sendReviewCode } from "@/lib/approvals";

// The public review page's actions. No session: the link's token and the
// emailed code are the only credentials, and approvals.ts checks both.

const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{24,64}$/, "This approval link doesn't work.");

export async function requestReviewCode(token: string): Promise<ActionResult<{ sentTo: string }>> {
  return toResult(() => sendReviewCode(tokenSchema.parse(token)));
}

const decisionSchema = z.object({
  token: tokenSchema,
  code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code from the email."),
  decision: z.enum(["APPROVED", "CHANGES_REQUESTED"]),
  note: z.string().trim().max(2000).optional(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
});

export async function submitReviewDecision(input: z.input<typeof decisionSchema>): Promise<ActionResult> {
  return toResult(async () => {
    const d = decisionSchema.parse(input);
    await decideWithCode({
      token: d.token,
      code: d.code,
      decision: d.decision,
      note: d.note,
      expectedHash: d.hash,
    });
    revalidatePath(`/approve/${d.token}`);
  });
}
