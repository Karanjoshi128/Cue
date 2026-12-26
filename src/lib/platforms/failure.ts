/** What to say about a platform call that failed. A time limit's own words are "The operation was aborted due to timeout". */
export function failureText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  return err.name === "TimeoutError" ? "The platform didn't answer in time." : err.message;
}
