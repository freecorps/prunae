import { expect, it } from "vitest";
import { acceptanceCriteria, fileMayOverride } from "../src/index.ts";

it("extracts source lines without examples or comments", () => {
  const body = ["Intro", "- [x] Revoke sessions", "~~~", "- [ ] fake", "~~~", "## Critérios de aceite",
    "1. Bloquear acesso", "<!-- hidden -->", "## Notes", "not a requirement"].join("\n");
  expect(acceptanceCriteria(body)).toEqual([{ line: 2, text: "Revoke sessions" }, { line: 7, text: "Bloquear acesso" }]);
  expect(fileMayOverride("intent.enabled", "all")).toBe(false);
});

it("keeps the section open under deeper headings", () => {
  const body = ["## Acceptance criteria", "### Login", "- a", "#### Errors", "- b", "### Logout", "- c", "## Notes", "- d"].join("\n");
  expect(acceptanceCriteria(body)).toEqual([{ line: 3, text: "a" }, { line: 5, text: "b" }, { line: 7, text: "c" }]);
});

it("ends the section at a same or higher level heading unless it opens another section", () => {
  expect(acceptanceCriteria("### Requirements\n- a\n### Notes\n- b")).toEqual([{ line: 2, text: "a" }]);
  expect(acceptanceCriteria("### Requirements\n- a\n# Notes\n- b\n#### Deeper\n- c")).toEqual([{ line: 2, text: "a" }]);
  expect(acceptanceCriteria("## Requirements\n- a\n## Acceptance criteria\n### Login\n- b\n##\n- c"))
    .toEqual([{ line: 2, text: "a" }, { line: 5, text: "b" }]);
});

it("keeps the outer section level when a section title is nested in it", () => {
  for (const nested of ["### Requirements", "Requirements:"]) {
    expect(acceptanceCriteria(`## Acceptance criteria\n${nested}\n- a\n### Logout\n- b\n## Notes\n- c`))
      .toEqual([{ line: 3, text: "a" }, { line: 5, text: "b" }]);
  }
});

it("ends a plain text section at any heading", () => {
  expect(acceptanceCriteria("Requirements:\n- a\n###### Notes\n- b")).toEqual([{ line: 2, text: "a" }]);
});

it("does not treat an issue reference as a heading", () => {
  expect(acceptanceCriteria("## Requirements\n- a\n#123 must be closed\n- #124 must be closed"))
    .toEqual([{ line: 2, text: "a" }, { line: 4, text: "#124 must be closed" }]);
});

const texts = (...lines: string[]) => acceptanceCriteria(lines.join("\n")).map(item => `${item.line}:${item.text}`);

it("skips thematic breaks and setext underlines inside a section", () => {
  expect(texts("Requirements", "---", "- one", "***", "___", "===", "- - -", "* * *", "--", "- two"))
    .toEqual(["3:one", "10:two"]);
  expect(texts("## Requirements", "**bold** rule", "- --flag works")).toEqual(["2:**bold** rule", "3:--flag works"]);
});

it("closes a fence only on a bare run of the same character and length", () => {
  expect(texts("```", "```ts", "- [ ] fake", "```", "- [ ] real")).toEqual(["5:real"]);
  expect(texts("````md", "```", "- [ ] fake", "~~~~", "- [ ] fake", "`````  ", "- [ ] real")).toEqual(["7:real"]);
  expect(texts("~~~ a`b", "- [ ] fake", "~~~", "- [ ] real")).toEqual(["4:real"]);
});

it("does not open a fence on inline code", () => {
  expect(texts("```npm test```", "- [ ] real")).toEqual(["2:real"]);
});

it("keeps comment openers in code as text", () => {
  expect(texts("- [ ] Strip `<!--` from input", "- [ ] second")).toEqual(["1:Strip `<!--` from input", "2:second"]);
  expect(texts("- [ ] Strip ``a ` <!--`` too <!-- hidden -->", "- [ ] second"))
    .toEqual(["1:Strip ``a ` <!--`` too", "2:second"]);
  expect(texts("```html <!--", "<!--", "```", "- [ ] real")).toEqual(["4:real"]);
});

it("still hides comments that only sit near backticks", () => {
  expect(texts("- [ ] a <!-- `x", "```", "- [ ] hidden", "` --> b", "- [ ] real")).toEqual(["1:a", "5:real"]);
  expect(texts("- [ ] a ` <!-- one --> b", "- [ ] c \\`<!-- two -->`")).toEqual(["1:a `  b", "2:c \\``"]);
  expect(texts("- [ ] shown", "<!-- never closed", "- [ ] hidden", "```", "- [ ] hidden")).toEqual(["1:shown"]);
});

it("stays linear on hostile bodies", () => {
  const runs = Array.from({ length: 1500 }, (_, i) => "`".repeat(i + 1)).join(" ");
  const started = performance.now();
  for (const body of ["<!--".repeat(16_000), "`<!--".repeat(200_000), "`<!--` ".repeat(100_000), `${runs} <!--`,
    "`".repeat(1_000_000), `Requirements\n${"- ".repeat(500_000)}x`, "<!-- -->".repeat(100_000)]) {
    acceptanceCriteria(body);
  }
  expect(performance.now() - started).toBeLessThan(2_000);
});
