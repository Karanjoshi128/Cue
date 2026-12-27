import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import {
  apiErrorResponse,
  readIdempotencyKey,
  readJson,
  requireApiUser,
} from "@/lib/api";
import {
  apiPostSummarySelect,
  createPostForUser,
  postSchema,
} from "@/lib/posts";

export const dynamic = "force-dynamic";
// `action: "now"` publishes inline: the video is pulled from storage, then uploaded
// to YouTube with a resumable PUT (~30 MB for a Short). That needs far longer
// than the default function budget.
export const maxDuration = 300;

/**
 * POST /api/v1/posts - create a post, and schedule or publish it.
 * Returns `{ id, status }`: 201 when created, 200 when an Idempotency-Key
 * matched an earlier request (nothing new is created in that case).
 */
export async function POST(req: Request) {
  try {
    const user = await requireApiUser(req, "api-post");
    const idempotencyKey = readIdempotencyKey(req);
    const data = postSchema.parse(await readJson(req));
    const { post, created } = await createPostForUser(user, data, {
      idempotencyKey,
      via: "api",
    });
    // approval PENDING: the post waits for a person to approve it in Cue
    // (always the case for YouTube posts made through the API).
    return NextResponse.json(
      { id: post.id, status: post.status, approval: post.approval },
      { status: created ? 201 : 200 },
    );
  } catch (e) {
    return apiErrorResponse(e);
  }
}

/**
 * Where the next page starts: after this post in the list's order. Its time and
 * id, not just its id, because the post may be deleted before the next call.
 */
const cursorAfter = (post: { createdAt: Date; id: string }) =>
  Buffer.from(`${post.createdAt.getTime()}|${post.id}`).toString("base64url");

const cursorSchema = z
  .string()
  .transform((cursor) => Buffer.from(cursor, "base64url").toString())
  .pipe(z.string().regex(/^\d{13}\|[\w-]+$/, "cursor must be a value from the X-Next-Cursor header."))
  .transform((after) => {
    const [createdAt, id] = after.split("|");
    return { createdAt: new Date(Number(createdAt)), id };
  });

const listQuerySchema = z.object({
  clientId: z.string().min(1).optional(),
  status: z
    .enum(["DRAFT", "SCHEDULED", "PUBLISHING", "PUBLISHED", "PARTIAL", "FAILED"])
    .optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1, "limit must be between 1 and 100.")
    .max(100, "limit must be between 1 and 100.")
    .default(20),
  cursor: cursorSchema.optional(),
});

/**
 * GET /api/v1/posts?clientId=&status=&limit=&cursor= - newest first. Empty query
 * params are treated as absent, so `?clientId=&status=` lists everything. When
 * there are more, X-Next-Cursor holds the cursor for the next call.
 */
export async function GET(req: Request) {
  try {
    const user = await requireApiUser(req);
    const params = Object.fromEntries(
      [...new URL(req.url).searchParams].filter(([, v]) => v !== ""),
    );
    const { cursor: after, ...query } = listQuerySchema.parse(params);

    // One more than asked for, to know whether there are more.
    const posts = await prisma.post.findMany({
      where: {
        client: { workspaceId: user.workspaceId },
        ...(query.clientId ? { clientId: query.clientId } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(after && {
          createdAt: { lte: after.createdAt },
          OR: [{ createdAt: { lt: after.createdAt } }, { id: { lt: after.id } }],
        }),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: query.limit + 1,
      select: { ...apiPostSummarySelect, createdAt: true },
    });
    const page = posts.slice(0, query.limit);
    return NextResponse.json(
      // createdAt is only for the cursor.
      page.map((post) => ({ ...post, createdAt: undefined })),
      { headers: posts.length > page.length ? { "X-Next-Cursor": cursorAfter(page[page.length - 1]) } : {} },
    );
  } catch (e) {
    return apiErrorResponse(e);
  }
}
