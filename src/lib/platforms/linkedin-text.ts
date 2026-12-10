/**
 * LinkedIn reads a post's `commentary` as "little text", where these characters
 * are markup and must be backslash-escaped to be shown as typed, even outside
 * a mention or hashtag:
 *   | { } @ [ ] ( ) < > # \ * _ ~
 * Sent bare, a caption with a bracket in it can be cut off at that point.
 * https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/little-text-format
 *
 * Two things stay as typed because LinkedIn should read them: hashtags, and a
 * full mention such as `@[Cue](urn:li:organization:123)`.
 */
const TOKEN =
  /(@\[[^[\]()\\]+\]\(urn:li:(?:person|organization):[\w-]+\))|((?<![\p{L}\p{M}\p{N}_/&#])#[\p{L}\p{M}\p{N}_]+)|([|{}@[\]()<>#\\*_~])/gu;

export function toLittleText(text: string): string {
  return text.replace(TOKEN, (match, mention, hashtag, reserved) =>
    reserved ? `\\${reserved}` : match,
  );
}
