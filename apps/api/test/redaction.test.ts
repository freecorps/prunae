import { chunkDiffFiles, parseUnifiedDiff, renderReviewPart } from "@freecorps/prunae-core";
import { describe, expect, it } from "vitest";
import { putJson } from "../src/review/trace.ts";

/** What `putJson` stores, and the model is later sent. */
async function stored(value: Record<string, unknown>): Promise<Record<string, unknown>> {
  let body = "";
  await putJson({ put: async (_: string, text: string) => void (body = text) } as unknown as R2Bucket, "k", value);
  return JSON.parse(body) as Record<string, unknown>;
}

const added = (path: string, lines: string[]) =>
  `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}\n`;
const render = (...files: string[]) => renderReviewPart(chunkDiffFiles(parseUnifiedDiff(files.join("")))[0]!);

describe("the stored input of a review part", () => {
  it("keeps every file after code that mentions a key mark (PR #138)", async () => {
    const diff = render(
      added("src/snippet.ts", ["const begins = /-----BEGIN [A-Z0-9 ]+-----/.test(line);", 'text.replace(/-----BEGIN.*?(?:-----END[^-]*-----|$)/g, "");', "open = begins;"]),
      added("src/total.ts", ["export const total = 1;"]),
      added("src/zone.ts", ["export const zone = 2;"]),
    );
    expect((await stored({ diff })).diff).toBe(diff);
  });

  it("still hides a real key, line by line", async () => {
    const body = Array.from({ length: 5 }, (_, i) => `MIIEpAIBAAKCAQEA9keybody${i}`.padEnd(64, "xY7"));
    const key = [`-----BEGIN ${"PRIVATE KEY"}-----`, ...body, "keybodyEnd4=="];
    for (const lines of [key, [...key, `-----END ${"PRIVATE KEY"}-----`]]) {
      const diff = render(added("deploy/key.txt", lines), added("src/total.ts", ["export const total = 1;"]));
      const out = (await stored({ diff })).diff as string;
      expect(out).not.toMatch(/keybody|MII/);
      expect(out).toContain("export const total = 1;");
      expect(out.split("\n")).toHaveLength(diff.split("\n").length);
    }
  });
});
