import { isScannable } from "./lookups.ts";

/** Bounded prompts derived exclusively from changed lines. */
export function focusQuestions(diff: string): string[] {
  const changed = diff.split("\n").filter(s => /^(?: +\d+|\s*\d+ +) [+-]/.test(s) && !/[+-]\s*(?:\/\/|\*|#)/.test(s)).join("\n");
  const questions: string[] = [];
  if (/\b(?:return|throw|continue|break|abort|defer|finally)\b/.test(changed))
    questions.push("Which early exit skips cleanup, rollback or release? Trace the resource owner on that exit.");
  if (/\b(?:function|def|func|fn|interface|export|type|class)\s+\w+/.test(changed))
    questions.push("Which unchanged caller would receive a different value or lose a required guarantee?");
  if (/\b(?:await|Promise|retry|lock|mutex|transaction)\b/.test(changed))
    questions.push("Can a retry or concurrent transition repeat a side effect or commit stale state?");
  return questions.slice(0, 2);
}

/** Only concrete repository paths in explicit absence claims are suitable for deterministic checks. */
export function missingPaths(claim: string): string[] {
  const paths = new Set<string>();
  for (const sentence of claim.split(/[\n!?]|\.\s+/)) {
    const match = /(?:^|\s)(?:(file|path)\s+)?([`'"]?)((?:[\w.-]+\/)*[\w.-]+)\2\s+(?:does not exist|doesn't exist|is missing|is absent|was not found|is not present)\s*(?:[.,;:]|$)/i.exec(sentence);
    if (!match) continue;
    const [, label, quote, raw] = match;
    if (!raw) continue;
    const path = raw.replace(/^\.\//, "");
    if (path.split("/").some(x => x === ".." || x === ".")) continue;
    // Bare root filenames follow the same rules as repository lookups. An explicit
    // file or path reference also covers extensionless files without treating symbols as paths.
    const explicit = !!label || raw.startsWith("./");
    const qualified = path.includes("/") && (!!quote || /\.[\w-]+$/.test(path));
    if (explicit || qualified || isScannable(path)) paths.add(path);
  }
  return [...paths].slice(0, 3);
}


/** Ignore the commit label in the generated preamble, never hashes or whitespace in code. */
export async function inputDigest(diff: string, context: string, settings: unknown): Promise<string> {
  const stable = context.replace(/^(# Context pack — review part \d+ at )[a-f0-9]{12}\n/, "$1<revision>\n");
  const bytes = new TextEncoder().encode(JSON.stringify([diff, stable, settings]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
