// Checks the LinkedIn caption escaping. Needs no database or network:
//   npx tsx scripts/test-linkedin-text.ts
import assert from "node:assert/strict";
import { toLittleText } from "../src/lib/platforms/linkedin-text";

const cases: [string, string, string][] = [
  ["plain text is unchanged", "Every client. On cue 🎬\n\nNext line, 100%!", "Every client. On cue 🎬\n\nNext line, 100%!"],
  ["brackets", "LinkedIn (profiles and Pages) [beta]", "LinkedIn \\(profiles and Pages\\) \\[beta\\]"],
  ["every reserved character", "|{}@[]()<>\\*_~", "\\|\\{\\}\\@\\[\\]\\(\\)\\<\\>\\\\\\*\\_\\~"],
  ["hashtags stay", "#SocialMedia #cue_2027 (#ad)", "#SocialMedia #cue_2027 \\(#ad\\)"],
  ["a lone # is text", "C# and # 1", "C\\# and \\# 1"],
  ["a URL fragment is not a hashtag", "https://trycue.space/#pricing", "https://trycue.space/\\#pricing"],
  ["underscores and an email", "hello@trycue.space my_file", "hello\\@trycue.space my\\_file"],
  ["a full mention stays", "Hi @[Cue](urn:li:organization:42)!", "Hi @[Cue](urn:li:organization:42)!"],
  ["a half mention is text", "@[Cue] (soon)", "\\@\\[Cue\\] \\(soon\\)"],
];

for (const [name, input, expected] of cases) {
  assert.equal(toLittleText(input), expected, name);
  console.log("ok", name);
}
console.log(`${cases.length} checks passed`);
process.exit();
