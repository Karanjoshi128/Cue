import { NextResponse, type NextRequest } from "next/server";
import { apiErrorResponse } from "@/lib/api";
import { requireWorkspaceId } from "@/lib/auth";
import { parseIds } from "@/lib/calendar-shared";
import { STATUS_IDS_MAX } from "@/lib/post-filters";
import type { StatusAnswer } from "@/lib/post-watch";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

/** How some of the workspace's posts stand right now: ?ids=a,b. Asked every few seconds while they go out (src/lib/post-watch.ts). */
export async function GET(req: NextRequest) {
  try {
    const workspaceId = await requireWorkspaceId();
    const ids = parseIds(req.nextUrl.searchParams.get("ids")).slice(0, STATUS_IDS_MAX);
    const posts = await prisma.post.findMany({
      where: { id: { in: ids }, client: { workspaceId } },
      select: {
        id: true,
        status: true,
        approval: true,
        targets: { orderBy: { id: "asc" }, select: { id: true, status: true, error: true, permalink: true } },
      },
    });
    return NextResponse.json({ workspaceId, posts } satisfies StatusAnswer, { headers: { "Cache-Control": "private, no-store" } });
  } catch (e) {
    return apiErrorResponse(e);
  }
}
