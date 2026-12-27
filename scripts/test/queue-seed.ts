/*
 * A workspace with more published posts than the Queue loads at first, and
 * with automations on posts that left Instagram, for browser.py. Apart from
 * the demo workspace, which stays as the other checks know it.
 * run-browser-tests.mjs runs it. Every name is invented.
 *
 * LOCAL ONLY. It refuses any database that isn't on localhost with "test" in
 * its name.
 */
import { PrismaClient } from "@prisma/client";
import { encrypt } from "@/lib/crypto";

const url = process.env.DATABASE_URL ?? "";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(url) || !/test/.test(url.split("/").pop() ?? "")) {
  console.error("Refusing: DATABASE_URL must be a local database with 'test' in its name.");
  process.exit(1);
}

const prisma = new PrismaClient();
const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000);

async function main() {
  const { id: workspaceId } = await prisma.workspace.create({ data: { id: "queue-demo", name: "Lakeside Studio" } });
  const { id: authorId } = await prisma.user.create({
    data: { email: "theo@lakeside.example", name: "Theo Lind", role: "ADMIN", workspaceId, memberships: { create: { workspaceId, role: "ADMIN" } } },
  });
  const { id: clientId } = await prisma.client.create({ data: { name: "Lakeside Bakery", workspaceId } });
  const { id: accountId } = await prisma.socialAccount.create({
    data: { clientId, platform: "LINKEDIN", displayName: "Lakeside Bakery", externalId: "lakeside", accessToken: encrypt("demo-not-a-real-token"), tokenExpires: hoursAgo(-1000), scopes: "demo" },
  });

  const published = Array.from({ length: 120 }, (_, i) => ({
    id: `lakeside-${i + 1}`,
    clientId,
    authorId,
    body: i === 119 ? "The first marmalade tart" : `Bread of the day ${i + 1}`,
    status: "PUBLISHED" as const,
    scheduledAt: hoursAgo(i + 1),
    createdAt: hoursAgo(i + 2),
  }));
  await prisma.post.createMany({ data: published });
  await prisma.postTarget.createMany({
    data: published.map((p) => ({ postId: p.id, accountId, platform: "LINKEDIN" as const, status: "PUBLISHED" as const, publishedAt: p.scheduledAt, permalink: "https://www.linkedin.com/feed/" })),
  });
  await prisma.post.create({ data: { clientId, authorId, body: "Rye bread, still a draft" } });
  await prisma.post.create({
    data: {
      clientId, authorId, body: "Burnt bread", status: "FAILED", scheduledAt: hoursAgo(1),
      targets: { create: { accountId, platform: "LINKEDIN", status: "FAILED", error: "LinkedIn was away" } },
    },
  });

  const instagram = await prisma.socialAccount.create({
    data: {
      clientId, platform: "INSTAGRAM", displayName: "@lakesidebakery", externalId: "17841400000002001", accessToken: encrypt("demo-not-a-real-token"), tokenExpires: hoursAgo(-1000),
      scopes: "instagram_business_basic,instagram_business_manage_comments,instagram_business_manage_messages", commentsCheckedAt: new Date(),
    },
  });
  // Instagram's stand-in (fake-platforms.mjs) has the posts called "here-" and none called "gone-".
  const watching = (name: string, mediaId: string, hoursMissing: number) => ({
    name, mediaId, clientId, accountId: instagram.id, scope: "ONE_POST" as const, keywords: ["bread"], dmText: "Here you go",
    mediaCaption: `${name}, comment BREAD`, mediaPermalink: `https://www.instagram.com/p/${mediaId}/`, mediaMissingSince: hoursAgo(hoursMissing),
  });
  await prisma.automationRule.createMany({
    data: [
      { ...watching("Sourdough class", "gone-class", 48), postId: published[0].id }, // as if it was scheduled in Cue
      { ...watching("Newest loaf", "gone-loaf", 48), nextPost: true },
      watching("Rye course", "gone-just-now", 0.1),
      watching("Opening hours", "here-again", 48),
      { name: "Price list", clientId, accountId: instagram.id, trigger: "DM_KEYWORD", keywords: ["price"], dmText: "Here you go" },
    ],
  });
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
