// Shared between the queue page (searchParam validation) and the queue list
// (filter pills) so the two never drift.
export const POST_FILTERS = [
  "ALL",
  "DRAFT",
  "SCHEDULED",
  "PUBLISHING",
  "PUBLISHED",
  "PARTIAL",
  "FAILED",
] as const;

export type PostFilter = (typeof POST_FILTERS)[number];

/** The most posts `/api/posts/status` answers about at once. */
export const STATUS_IDS_MAX = 50;

/** Published posts per page of the Queue, and the most "Show more" goes to. */
export const PUBLISHED_PAGE = 50;
export const PUBLISHED_MAX = 500;

/**
 * What a search looks for: at most 100 characters, and none that the database
 * refuses or an address can't carry. The list and the server both read it this
 * way, so the list knows whether its posts are for what's in the box.
 */
export function searchText(text: string): string {
  return text.slice(0, 100).replace(/[\0\p{Cs}]/gu, "").trim();
}
