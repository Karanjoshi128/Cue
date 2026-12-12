import { getPlatformAdminEmail } from "@/lib/admin-guard";
import { getLiveVisits } from "@/lib/site-analytics/reports";

// Polled every 15 seconds by the "Live now" panel on /admin/analytics.
// Platform admins only; everyone else gets a plain 404.

export const dynamic = "force-dynamic";

export async function GET() {
  if (!(await getPlatformAdminEmail())) return new Response("Not found", { status: 404 });
  const visits = await getLiveVisits();
  return Response.json({ visits }, { headers: { "Cache-Control": "no-store" } });
}
