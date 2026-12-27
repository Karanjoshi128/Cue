/**
 * The first `length` characters of a text. An emoji counts as two of them, and
 * the database refuses a text that ends with half of one, so that half goes too.
 */
export function cut(text: string, length: number): string {
  return text.slice(0, length).replace(/[\uD800-\uDBFF]$/, "");
}
