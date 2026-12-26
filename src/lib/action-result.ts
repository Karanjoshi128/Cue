// Server Actions that can fail in ways the user should read ("your plan
// includes 2 clients") return their failure instead of throwing it: a
// production build replaces a thrown error's message with a generic one.

export type ActionResult<T = void> = { ok: true; data: T } | { ok: false; error: string };

/** Client side: the data, or the action's message thrown as a normal Error. */
export function unwrap<T>(result: ActionResult<T>): T {
  if (!result.ok) throw new Error(result.error);
  return result.data;
}

/**
 * Client side: an action's answer, or a failure when none came, like on a lost
 * connection. An error thrown in a transition would replace the whole page,
 * with everything typed into it.
 */
export async function answered<T>(action: Promise<T>): Promise<T | { ok: false; error: string }> {
  try {
    return await action;
  } catch {
    return { ok: false, error: "Couldn't reach Cue. Try again." };
  }
}
