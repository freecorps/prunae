import { describe, expect, it } from "vitest";
import { recommendedRoleReasoning, resolveRoleReasoning } from "../src/review/roleReasoning.ts";

describe("per-role reasoning", () => {
  it("auto follows the model recommendation: DeepSeek reviews without thinking and verifies with it", () => {
    for (const model of ["deepseek-v4.1-flash", "deepseek-v4.1-flash-eco", "opendesign/DeepSeek-V4.1-Flash"]) {
      expect(resolveRoleReasoning("auto", model, "review")).toBe("none");
      expect(resolveRoleReasoning(undefined, model, "verify")).toBe("high");
    }
  });

  it("leaves models without a recommendation to the provider default", () => {
    expect(recommendedRoleReasoning("gpt-5.2", "review")).toBeUndefined();
    expect(resolveRoleReasoning("auto", "claude-sonnet-5-5", "verify")).toBeUndefined();
  });

  it("a pinned level always wins", () => {
    expect(resolveRoleReasoning("high", "deepseek-v4.1-flash", "review")).toBe("high");
    expect(resolveRoleReasoning("none", "deepseek-v4.1-flash", "verify")).toBe("none");
    expect(resolveRoleReasoning("low", "gpt-5.2", "review")).toBe("low");
  });
});
