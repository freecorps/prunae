// @vitest-environment node
import { expect, it } from "vite-plus/test";
import { codeToHtml, type CodeLanguage } from "../src/lib/highlighter";

const snippets: Record<CodeLanguage, string> = {
  diff: "+added",
  go: "package main",
  javascript: "const value = true;",
  json: '{"value": true}',
  sql: "SELECT 42;",
  tsx: "const view = <div />;",
  typescript: "const value: number = 42;",
};

it.each(["one-light", "one-dark-pro"] as const)("highlights every supported language with %s", async (theme) => {
  for (const lang of Object.keys(snippets) as CodeLanguage[]) {
    const html = await codeToHtml(snippets[lang], { lang, theme });
    expect(html).toContain(theme);
    expect(html).toContain('<span style="color:');
  }
});
