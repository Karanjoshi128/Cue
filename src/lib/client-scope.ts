import { cookies } from "next/headers";
import { SCOPE_COOKIE } from "@/lib/scope";

/**
 * The client the app is currently scoped to (via the topbar switcher), or
 * undefined for "All clients". Read server-side in each data page.
 */
export async function getScopeClientId(): Promise<string | undefined> {
  const store = await cookies();
  const value = store.get(SCOPE_COOKIE)?.value;
  return value && value !== "all" ? value : undefined;
}

/** For a change of workspace: another one's client ids mean nothing there. */
export async function resetClientScope() {
  (await cookies()).set(SCOPE_COOKIE, "all", {
    path: "/",
    maxAge: 31536000,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
  });
}
