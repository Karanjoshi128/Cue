/**
 * Every Supabase client needs these, or it writes the session cookie back
 * without them. The cookie travels over HTTPS only (local development is plain
 * http). Never add a `name` here: it would sign everyone out.
 */
export const sessionCookieOptions = { secure: process.env.NODE_ENV === "production" };
