import { NextResponse } from "next/server";
import { openEmailedLink } from "@/lib/approvals";
import { publicUrl } from "@/lib/public-url";

// The "Review the post" button in the approval email. It trusts this browser
// for that one link (so the approver decides in one click) and moves on to
// the normal review page, which keeps the email-only secret out of the
// address bar. Mail scanners that open the link only get a cookie of their own.

type Ctx = { params: Promise<{ token: string }> };

export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: Ctx) {
  const { token } = await params;
  const { to, trust } = await openEmailedLink(token);
  const res = NextResponse.redirect(publicUrl(to, req), 303);
  if (trust) res.cookies.set(trust.name, trust.value, trust.options);
  res.headers.set("Cache-Control", "no-store");
  res.headers.set("Referrer-Policy", "no-referrer");
  res.headers.set("X-Robots-Tag", "noindex");
  return res;
}
