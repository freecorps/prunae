import { expect, it } from "vitest";
import { acceptanceCriteria, fileMayOverride } from "../src/index.ts";

it("extracts source lines without examples or comments", () => {
  const body = ["Intro", "- [x] Revoke sessions", "~~~", "- [ ] fake", "~~~", "## Critérios de aceite",
    "1. Bloquear acesso", "<!-- hidden -->", "## Notes", "not a requirement"].join("\n");
  expect(acceptanceCriteria(body)).toEqual([{ line: 2, text: "Revoke sessions" }, { line: 7, text: "Bloquear acesso" }]);
  expect(fileMayOverride("intent.enabled", "all")).toBe(false);
});
