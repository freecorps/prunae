import { createBundledHighlighter, createSingletonShorthands } from "shiki/core";
import { createOnigurumaEngine } from "shiki/engine/oniguruma";
import type { CodeSnippet } from "@/components/reviews/types";
import type { ChatCodeLanguage } from "./use-chat-data";

export type CodeLanguage = NonNullable<CodeSnippet["language"]> | ChatCodeLanguage;

// Explicit imports keep unused grammars out of the build and load each supported language on demand.
const createHighlighter = createBundledHighlighter<CodeLanguage, "one-light" | "one-dark-pro">({
  langs: {
    diff: () => import("@shikijs/langs/diff"),
    go: () => import("@shikijs/langs/go"),
    javascript: () => import("@shikijs/langs/javascript"),
    json: () => import("@shikijs/langs/json"),
    sql: () => import("@shikijs/langs/sql"),
    tsx: () => import("@shikijs/langs/tsx"),
    typescript: () => import("@shikijs/langs/typescript"),
  },
  themes: {
    "one-light": () => import("@shikijs/themes/one-light"),
    "one-dark-pro": () => import("@shikijs/themes/one-dark-pro"),
  },
  engine: () => createOnigurumaEngine(import("shiki/wasm")),
});

export const { codeToHtml } = createSingletonShorthands(createHighlighter);
