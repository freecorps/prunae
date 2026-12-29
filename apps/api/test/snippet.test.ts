import { parseUnifiedDiff } from "@freecorps/prunae-core";
import { describe, expect, it } from "vitest";
import { findingSnippet } from "../src/review/snippet.ts";

/** A new file whose lines are `body`. */
const added = (body: string[]) =>
  parseUnifiedDiff(`diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -0,0 +1,${body.length} @@\n${body.map((l) => `+${l}`).join("\n")}\n`)[0];

const BODY = Array.from({ length: 12 }, (_, i) => `MIIEpAIBAAKCAQEAkeybody${String(i).padStart(2, "0")}`.padEnd(64, "x"));
const LAST = "keybodyEnd4==";
const BEGIN = "-----BEGIN RSA PRIVATE KEY-----";
const END = "-----END RSA PRIVATE KEY-----";

describe("findingSnippet", () => {
  it.each([
    ["its first line", ["before", BEGIN, ...BODY, END, "after"], 2],
    ["its middle", ["before", BEGIN, ...BODY, END, "after"], 9],
    ["the line after it", ["before", BEGIN, ...BODY, END, "after"], 16],
    ["a key whose BEGIN is not in the hunk", [...BODY, END, "after"], 12],
    ["a key with a short last line and no BEGIN in the hunk", [...BODY, LAST, END, "after"], 13],
    ["a hunk inside a key, with neither marker", BODY.slice(0, 7), 4],
    ["the end of a key, with neither marker", [...BODY.slice(0, 3), LAST], 3],
    ["the last two lines of a key, with neither marker", [BODY[0]!, LAST], 2],
    ["one line of a key, alone in its hunk", [BODY[0]!], 1],
    ["a quoted key, with neither marker", BODY.slice(0, 7).map((l) => `  "${l}\\n" +`), 4],
    ["a key whose END is not in the hunk", ["before", BEGIN, ...BODY], 12],
  ])("never shows a private key: the finding is at %s", (_, lines, line) => {
    const snippet = findingSnippet(added(lines), line)!;
    expect(snippet.code).toContain("[REDACTED]");
    expect(snippet.code).not.toContain("keybody");
  });

  it("keeps line numbers and the code around a key", () => {
    expect(findingSnippet(added(["before", BEGIN, ...BODY, END, "after"]), 15)).toEqual({
      code: [...Array.from({ length: 5 }, () => "[REDACTED]"), "after"].join("\n"),
      startLine: 11,
    });
  });

  it("leaves ordinary code alone", () => {
    const code = ["import { a } from './a.ts';", "const sha =", "  'da39a3ee5e6b4b0d3255bfef95601890afd80709';", "return", "}"];
    expect(findingSnippet(added(code), 3)!.code).toBe(code.join("\n"));
  });

  it("keeps the code that follows base64 data", () => {
    const code = [BODY[0]!, BODY[1]!, "done", "}"];
    expect(findingSnippet(added(code), 3)!.code).toBe("[REDACTED]\n[REDACTED]\ndone\n}");
  });

  it("keeps the code after a line that only mentions a key mark", () => {
    const code = ["const begins = /-----BEGIN [A-Z ]+-----/.test(line);", "const ends = isEnd(line);", "return begins;"];
    expect(findingSnippet(added(code), 2)!.code).toBe("const begins = /[REDACTED]\nconst ends = isEnd(line);\nreturn begins;");
  });

  it("still masks other credentials", () => {
    expect(findingSnippet(added([`const t = "ghp_${"a".repeat(36)}";`]), 1)!.code).not.toContain("aaaa");
  });

  it("stays fast on huge lines of base64 punctuation", () => {
    const huge = `${"/".repeat(100_000)} a b`;
    expect(findingSnippet(added([huge, huge]), 1)!.code).toHaveLength(1003);
  }, 2_000);

  it("clips a minified line and starts a long range at its line", () => {
    expect(findingSnippet(added(["y".repeat(200_000)]), 1)!.code).toHaveLength(501);
    const long = findingSnippet(added(Array.from({ length: 100 }, (_, i) => `l${i + 1}`)), 50, 90)!;
    expect(long.startLine).toBe(46);
    expect(long.code.split("\n")).toHaveLength(40);
  });
});
