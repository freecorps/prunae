import { describe, expect, it } from "vitest";
import { chunkDiffFiles, parseUnifiedDiff, redactAutofixSecrets, redactPem, renderReviewPart } from "../src/index.ts";

// Assembled at runtime so no literal key is committed.
const mark = (side: "BEGIN" | "END", label = "RSA PRIVATE KEY") => `-----${side} ${label}-----`;
const BODY = Array.from({ length: 6 }, (_, i) => `MIIEpAIBAAKCAQEA9keybody${i}`.padEnd(64, "xY7"));
const LAST = "keybodyEnd4==";
const PEM = [mark("BEGIN"), ...BODY, LAST, mark("END")];

const diffOf = (hunks: string[][]) =>
  ["diff --git a/k.txt b/k.txt", "--- a/k.txt", "+++ b/k.txt", ...hunks.flatMap((lines, i) => {
    const count = (kinds: string) => lines.filter((l) => kinds.includes(l[0]!)).length;
    return [`@@ -${i * 100 + 1},${count(" -")} +${i * 100 + 1},${count(" +")} @@`, ...lines];
  }), ""].join("\n");
const render = (diff: string) => chunkDiffFiles(parseUnifiedDiff(diff)).map(renderReviewPart).join("");
const lineCount = (text: string) => text.split("\n").length;

describe("redactPem", () => {
  it("keeps everything after code that only mentions a BEGIN mark", () => {
    const code = [
      `const begins = /-----BEGIN [A-Z ]+-----/.test(line);`,
      `  .replace(/-----BEGIN[\\s\\S]*?(?:-----END[^-]*-----|$)/g, "x");`,
      `const PEM = "${mark("BEGIN")}";`,
      `if (text.startsWith("${mark("BEGIN")}")) return parse(text);`,
      `const pem = "${mark("BEGIN")}\\n" + body + "\\n${mark("END")}";`,
      `// A key starts with ${mark("BEGIN")}`,
      "",
      "export function next() {",
      "  return 1;",
      "}",
    ].join("\n");
    expect(redactPem(code)).toEqual({ text: code, redactions: 0 });
    expect(redactAutofixSecrets(code).text).toBe(code);
  });

  it.each<[string, string]>([
    ["a plain block", PEM.join("\n")],
    ["CRLF line endings", PEM.join("\r\n")],
    ["a key cut off before its END", PEM.slice(0, 5).join("\n")],
    ["a key cut off in the middle of a line", PEM.join("\n").slice(0, 150)],
    ["added lines", PEM.map((l) => `+${l}`).join("\n")],
    ["deleted lines", PEM.map((l) => `-${l}`).join("\n")],
    ["context lines, cut off", PEM.slice(0, 4).map((l) => ` ${l}`).join("\n")],
    ["an indented YAML block", ["key: |", ...PEM.map((l) => `    ${l}`)].join("\n")],
    ["escaped newlines", `KEY="${PEM.join("\\n")}\\n"`],
    ["escaped newlines, cut off", `{"private_key":"${PEM.slice(0, 4).join("\\n")}`],
    ["a short escaped key, cut off, with JSON after it", `{"private_key":"${mark("BEGIN")}\\nMIIkeybody","port":1}`],
    ["twice escaped newlines", `{"args":"{\\"key\\":\\"${PEM.join("\\\\n")}\\"}"}`],
    ["concatenated strings", PEM.map((l) => `  "${l}\\n" +`).join("\n")],
    ["concatenated strings on added lines, cut off", PEM.slice(0, 5).map((l) => `+  "${l}\\n" +`).join("\n")],
    ["an array of strings", PEM.map((l) => `  '${l}',`).join("\n")],
    ["a key appended line by line", PEM.map((l) => `key += "${l}\\n";`).join("\n")],
    ["one line with spaces", PEM.join(" ")],
    ["one line with spaces, cut off", PEM.slice(0, 7).join(" ")],
    ["one unbroken run", `${mark("BEGIN")}${BODY.join("")}`],
    ["a comment block", PEM.map((l) => `# ${l}`).join("\n")],
    ["armor headers", [mark("BEGIN"), "Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,0A1B", "", ...BODY, LAST, mark("END")].join("\n")],
    ["commented armor headers", ["-- key", mark("BEGIN"), "Proc-Type: 4,ENCRYPTED", "", ...BODY, LAST, mark("END")].map((line) => `// ${line}`).join("\n")],
    ["a PGP key", [mark("BEGIN", "PGP PRIVATE KEY BLOCK"), "Version: GnuPG v2", "", ...BODY, "=keybody", mark("END", "PGP PRIVATE KEY BLOCK")].join("\n")],
    ["a replaced key", [` ${PEM[0]}`, ...PEM.slice(1, -1).map((l) => `-${l}`), ...PEM.slice(1, -1).map((l) => `+${l}`), ` ${PEM.at(-1)}`].join("\n")],
  ])("hides a key: %s", (_, key) => {
    const text = `before\n${key}`;
    for (const out of [redactPem(text).text, redactAutofixSecrets(text).text]) {
      expect(out).not.toMatch(/keybody|MII/);
      expect(out).toContain("[REDACTED]");
      expect(out.startsWith("before\n")).toBe(true);
      expect(lineCount(out)).toBe(lineCount(text));
    }
    expect(redactPem(text).redactions).toBe(1);
  });

  it("keeps the line numbers, markers and code of a rendered diff around a key", () => {
    const text = render(diffOf([[" const a = 1;", ...PEM.map((l) => `+${l}`), "+const b = 2;", " done();"]]));
    const out = redactPem(text).text;
    expect(out).not.toMatch(/keybody|MII/);
    const [before, after] = [text.split("\n"), out.split("\n")];
    expect(after).toHaveLength(before.length);
    const gutter = (l: string) => l.slice(0, 6);
    expect(after.map(gutter)).toEqual(before.map(gutter));
    expect(after.filter((l) => l.includes("const") || l.includes("done"))).toEqual(before.filter((l) => l.includes("const") || l.includes("done")));
  });

  it("hides a key that goes on in the next hunk, and nothing else there", () => {
    const text = render(diffOf([
      [...PEM.slice(0, 3).map((l) => ` ${l}`)],
      [` ${BODY[3]}`, ` ${LAST}`, ` ${PEM.at(-1)}`, "+const kept = true;"],
      ["+const alsoKept = 'components/Reviews/FindingsInspector/Panels/index';"],
    ]));
    const out = redactPem(text).text;
    expect(out).not.toMatch(/keybody|MII/);
    expect(out).toContain("const kept = true;");
    expect(out).toContain("FindingsInspector/Panels");
    expect(lineCount(out)).toBe(lineCount(text));
    const tail = render(diffOf([PEM.slice(0, 3).map((l) => ` ${l}`), [` ${LAST}`, ` ${PEM.at(-1)}`]]));
    expect(redactPem(tail).text).not.toContain("keybody");
  });

  it("hides certificates too, except where only private keys count", () => {
    const cert = [mark("BEGIN", "CERTIFICATE"), ...BODY, mark("END", "CERTIFICATE")].join("\n");
    expect(redactPem(cert).text).not.toContain("keybody");
    expect(redactPem(cert, { privateOnly: true })).toEqual({ text: cert, redactions: 0 });
  });

  it("stays fast on huge input", () => {
    const start = performance.now();
    for (const filler of ["\\", " ", "/", "a ", "1 ", '"', "MIIE", `${mark("BEGIN")} x `]) redactPem(mark("BEGIN") + "\n" + filler.repeat(200_000 / filler.length));
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
