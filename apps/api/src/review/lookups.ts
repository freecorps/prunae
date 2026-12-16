/**
 * Deterministic lookup executor for a part's single lookup round.
 *
 * Every lookup the model asked for in Turn 1 runs concurrently (`Promise.all`) against the per-commit R2 snapshot
 * cache (which falls back to the GitHub API once per `(sha, path)`). Output is bounded per call and across the whole
 * round, in call order, so the same requests over the same commit always render the same tool results. Each result
 * carries structured evidence (exact files and line ranges read, matches found) for Turn 2, the trace, and the
 * self-critique stage (#17).
 */
import { detectLanguage, estimateTokens, findIdentifierLines, matchGlob } from "@freecorps/prunae-core";
import type { SnapshotCache, SnapshotTree } from "../context/snapshotCache.ts";
import type { LlmToolCall } from "../llm/types.ts";
import { isLookupTool, normalizeFindingPath, parseLooseJson, type LookupToolName } from "./tools.ts";

export type LookupSource = Pick<SnapshotCache, "getFile" | "getTree">;

export interface LookupLimits {
  /** Lookup calls honored per round; extra calls get an error result. Default 8. */
  maxCalls: number;
  /** Rendered tokens per tool result. Default 2 000. */
  maxTokensPerCall: number;
  /** Rendered tokens across the round. Default 12 000. */
  maxTotalTokens: number;
  /** Files scanned by one `search_files` / `find_usages`. Default 80. */
  maxScanFiles: number;
  /** Files above this size (from the tree) are not scanned. Default 200 000 bytes. */
  maxScanFileBytes: number;
  /** Matching lines listed per search. Default 30. */
  maxMatches: number;
  /** Lines returned by `read_file` without an explicit range. Default 200. */
  defaultReadLines: number;
  /** Wall-clock bound for the whole round. Default 20 000 ms. */
  timeoutMs: number;
}

export const DEFAULT_LOOKUP_LIMITS: Readonly<LookupLimits> = {
  maxCalls: 8,
  maxTokensPerCall: 2_000,
  maxTotalTokens: 12_000,
  maxScanFiles: 80,
  maxScanFileBytes: 200_000,
  maxMatches: 30,
  defaultReadLines: 200,
  timeoutMs: 20_000,
};

export interface LookupContext {
  source: LookupSource;
  headSha: string;
  baseSha?: string;
  /** Paths changed by the PR: scanned first. */
  priorityPaths?: readonly string[];
  limits?: Partial<LookupLimits>;
}

/** One file range a lookup actually read and showed. */
export interface LookupFileEvidence {
  path: string;
  revision: "head" | "base";
  sha: string;
  startLine: number;
  endLine: number;
}

export interface LookupEvidence {
  toolCallId: string;
  tool: LookupToolName | string;
  /** Normalized arguments. */
  args: Record<string, unknown>;
  ok: boolean;
  error?: string;
  files: LookupFileEvidence[];
  matches: number;
  scannedFiles: number;
  truncated: boolean;
  tokens: number;
  durationMs: number;
}

export interface LookupResult {
  toolCallId: string;
  name: string;
  /** Exactly what Turn 2 sees as the tool result. */
  content: string;
  isError: boolean;
  evidence: LookupEvidence;
}

export interface LookupRound {
  results: LookupResult[];
  totalTokens: number;
  durationMs: number;
}

const TEXT_EXTENSIONS =
  /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|scala|rb|php|cs|swift|c|cc|cpp|h|hpp|m|mm|sql|sh|bash|zsh|ya?ml|toml|json|jsonc|md|mdx|txt|html?|css|scss|less|vue|svelte|astro|graphql|gql|proto|tf|hcl|ini|cfg|conf|env\.example|dockerfile|gradle|xml|lua|ex|exs|erl|dart|r|jl|zig|nim|sol)$/i;

export function isScannable(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return TEXT_EXTENSIONS.test(path) || /^(?:Dockerfile|Makefile|Procfile)$/.test(base);
}

class LookupInputError extends Error {}

function readArgs(call: LlmToolCall): Record<string, unknown> {
  let value: unknown;
  try {
    value = call.arguments.trim() === "" ? {} : parseLooseJson(call.arguments);
  } catch {
    throw new LookupInputError("arguments are not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new LookupInputError("arguments must be an object");
  return value as Record<string, unknown>;
}

function str(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

function int(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 1 ? Math.trunc(n) : undefined;
}

/** Keeps whole lines while the rendered text fits `maxTokens`. */
function fitLines(header: string, lines: readonly string[], maxTokens: number): { text: string; kept: number; truncated: boolean } {
  let text = header;
  let used = estimateTokens(text);
  let kept = 0;
  for (const line of lines) {
    const piece = `${line}\n`;
    const cost = estimateTokens(piece);
    if (used + cost > maxTokens) {
      return { text: `${text}… [truncated: ${lines.length - kept} more line(s) not shown]\n`, kept, truncated: true };
    }
    text += piece;
    used += cost;
    kept += 1;
  }
  return { text, kept, truncated: false };
}

interface Rendered {
  content: string;
  files: LookupFileEvidence[];
  matches: number;
  scannedFiles: number;
  truncated: boolean;
  args: Record<string, unknown>;
}

function scanOrder(tree: SnapshotTree, priority: readonly string[], glob: string | undefined, limits: LookupLimits): string[] {
  const candidates = tree.files.filter(
    (f) => isScannable(f.path) && (f.size === null || f.size <= limits.maxScanFileBytes) && (!glob || matchGlob(glob, f.path)),
  );
  const prioritySet = new Set(priority);
  const priorityDirs = new Set(priority.map((p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "")));
  const rank = (path: string) => {
    if (prioritySet.has(path)) return 0;
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    return priorityDirs.has(dir) ? 1 : 2;
  };
  return candidates
    .map((f) => f.path)
    .sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, limits.maxScanFiles);
}

async function readFile(ctx: LookupContext, limits: LookupLimits, args: Record<string, unknown>): Promise<Rendered> {
  const rawPath = str(args, "path");
  if (!rawPath) throw new LookupInputError("`path` is required");
  const path = normalizeFindingPath(rawPath);
  const revision = str(args, "revision") === "base" && ctx.baseSha ? "base" : "head";
  const sha = revision === "base" ? (ctx.baseSha as string) : ctx.headSha;
  const file = await ctx.source.getFile(sha, path);
  const normalized: Record<string, unknown> = { path, revision };
  if (file.kind !== "text") {
    throw new LookupInputError(`${path} is not readable at ${revision} (${file.kind})`);
  }
  const all = file.text.endsWith("\n") ? file.text.slice(0, -1).split("\n") : file.text.split("\n");
  const start = Math.min(int(args, "startLine") ?? 1, Math.max(1, all.length));
  const requestedEnd = int(args, "endLine");
  const end = Math.min(all.length, Math.max(start, requestedEnd ?? start + limits.defaultReadLines - 1));
  normalized.startLine = start;
  normalized.endLine = end;
  const width = String(end).length;
  const lines = all.slice(start - 1, end).map((line, i) => `${String(start + i).padStart(width)} | ${line}`);
  const header = `${path} @ ${revision} (${sha.slice(0, 12)}), lines ${start}-${end} of ${all.length}\n`;
  const fitted = fitLines(header, lines, limits.maxTokensPerCall);
  const shownEnd = fitted.kept > 0 ? start + fitted.kept - 1 : start;
  return {
    content: fitted.text,
    files: fitted.kept > 0 ? [{ path, revision, sha, startLine: start, endLine: shownEnd }] : [],
    matches: 0,
    scannedFiles: 1,
    truncated: fitted.truncated || (requestedEnd === undefined && end < all.length),
    args: normalized,
  };
}

interface Match {
  path: string;
  line: number;
  text: string;
  definition: boolean;
}

async function scan(
  ctx: LookupContext,
  limits: LookupLimits,
  glob: string | undefined,
  matchFile: (path: string, text: string) => Match[],
): Promise<{ matches: Match[]; scanned: number; capped: boolean }> {
  const tree = await ctx.source.getTree(ctx.headSha);
  const paths = scanOrder(tree, ctx.priorityPaths ?? [], glob, limits);
  const files = await Promise.all(paths.map((p) => ctx.source.getFile(ctx.headSha, p)));
  const matches: Match[] = [];
  for (const file of files) {
    if (file.kind !== "text") continue;
    matches.push(...matchFile(file.path, file.text));
  }
  matches.sort((a, b) => Number(b.definition) - Number(a.definition));
  const eligible = tree.files.filter((f) => !glob || matchGlob(glob, f.path)).length;
  return { matches, scanned: paths.length, capped: tree.truncated || eligible > paths.length };
}

function renderMatches(header: string, matches: Match[], limits: LookupLimits, headSha: string, scanCapped: boolean): Omit<Rendered, "args" | "scannedFiles"> {
  const listed = matches.slice(0, limits.maxMatches);
  const lines = listed.map((m) => `${m.path}:${m.line}:${m.definition ? " [definition]" : ""} ${m.text.trim().slice(0, 240)}`);
  const fitted = fitLines(header, lines.length > 0 ? lines : ["(no matches)"], limits.maxTokensPerCall);
  const shown = listed.slice(0, lines.length > 0 ? fitted.kept : 0);
  let content = fitted.text;
  if (matches.length > listed.length) content += `… ${matches.length - listed.length} more match(es) not listed\n`;
  if (scanCapped) content += "Note: not every repository file was scanned; narrow with pathGlob if this is incomplete.\n";
  return {
    content,
    files: shown.map((m) => ({ path: m.path, revision: "head", sha: headSha, startLine: m.line, endLine: m.line })),
    matches: matches.length,
    truncated: fitted.truncated || matches.length > listed.length || scanCapped,
  };
}

async function searchFiles(ctx: LookupContext, limits: LookupLimits, args: Record<string, unknown>): Promise<Rendered> {
  const query = typeof args.query === "string" ? args.query : "";
  if (query.trim().length < 3) throw new LookupInputError("`query` must be at least 3 characters");
  const glob = str(args, "pathGlob");
  const caseSensitive = args.caseSensitive === true;
  const needle = caseSensitive ? query : query.toLowerCase();
  const { matches, scanned, capped } = await scan(ctx, limits, glob, (path, text) => {
    const out: Match[] = [];
    text.split("\n").forEach((line, i) => {
      if ((caseSensitive ? line : line.toLowerCase()).includes(needle)) out.push({ path, line: i + 1, text: line, definition: false });
    });
    return out;
  });
  const header = `search_files ${JSON.stringify(query)}${glob ? ` in ${glob}` : ""}: ${matches.length} match(es) in ${scanned} file(s) scanned\n`;
  const normalized: Record<string, unknown> = { query, caseSensitive };
  if (glob) normalized.pathGlob = glob;
  return { ...renderMatches(header, matches, limits, ctx.headSha, capped), scannedFiles: scanned, args: normalized };
}

const DEFINITION_RE = (name: string) =>
  new RegExp(
    `(?:\\b(?:function|class|interface|type|enum|const|let|var|def|fn|func|struct|trait|impl)\\s+\\*?\\s*${name}\\b)|(?:^\\s*(?:export\\s+)?(?:async\\s+)?${name}\\s*[(=:])`,
  );

async function findUsages(ctx: LookupContext, limits: LookupLimits, args: Record<string, unknown>): Promise<Rendered> {
  const raw = str(args, "symbol");
  if (!raw) throw new LookupInputError("`symbol` is required");
  const symbol = raw.split(/[.:#]+/).filter(Boolean).pop() ?? raw;
  if (!/^[A-Za-z_$][\w$]*$/.test(symbol)) throw new LookupInputError(`${JSON.stringify(raw)} is not an identifier`);
  const glob = str(args, "pathGlob");
  const definition = DEFINITION_RE(symbol.replace(/\$/g, "\\$"));
  const { matches, scanned, capped } = await scan(ctx, limits, glob, (path, text) => {
    const lines = findIdentifierLines(text, path, [symbol], detectLanguage(path)).get(symbol) ?? [];
    const source = text.split("\n");
    return lines.map((n) => {
      const line = source[n - 1] ?? "";
      return { path, line: n, text: line, definition: definition.test(line) };
    });
  });
  const defs = matches.filter((m) => m.definition).length;
  const header = `find_usages ${symbol}${glob ? ` in ${glob}` : ""}: ${defs} definition(s), ${matches.length - defs} reference(s) in ${scanned} file(s) scanned\n`;
  const normalized: Record<string, unknown> = { symbol };
  if (glob) normalized.pathGlob = glob;
  return { ...renderMatches(header, matches, limits, ctx.headSha, capped), scannedFiles: scanned, args: normalized };
}

function errorResult(call: LlmToolCall, message: string, args: Record<string, unknown>, durationMs: number): LookupResult {
  const content = `Lookup failed: ${message}\n`;
  return {
    toolCallId: call.id,
    name: call.name,
    content,
    isError: true,
    evidence: {
      toolCallId: call.id,
      tool: call.name,
      args,
      ok: false,
      error: message,
      files: [],
      matches: 0,
      scannedFiles: 0,
      truncated: false,
      tokens: estimateTokens(content),
      durationMs,
    },
  };
}

class LookupTimeout extends Error {}

/**
 * Runs one lookup round. Calls beyond `maxCalls`, unknown tools and invalid arguments produce error results (never
 * exceptions), so Turn 2 always gets exactly one result per requested call.
 */
export async function executeLookups(calls: readonly LlmToolCall[], ctx: LookupContext, now: () => number = Date.now): Promise<LookupRound> {
  const limits: LookupLimits = { ...DEFAULT_LOOKUP_LIMITS, ...(ctx.limits ?? {}) };
  const started = now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LookupTimeout(`lookup round exceeded ${limits.timeoutMs} ms`)), limits.timeoutMs);
  });
  timeout.catch(() => undefined);

  const runOne = async (call: LlmToolCall, index: number): Promise<LookupResult> => {
    const t0 = now();
    let args: Record<string, unknown> = {};
    try {
      if (index >= limits.maxCalls) throw new LookupInputError(`only ${limits.maxCalls} lookups are allowed per round`);
      if (!isLookupTool(call.name)) throw new LookupInputError(`unknown tool "${call.name}"`);
      args = readArgs(call);
      const work =
        call.name === "read_file"
          ? readFile(ctx, limits, args)
          : call.name === "search_files"
            ? searchFiles(ctx, limits, args)
            : findUsages(ctx, limits, args);
      const rendered = await Promise.race([work, timeout]);
      return {
        toolCallId: call.id,
        name: call.name,
        content: rendered.content,
        isError: false,
        evidence: {
          toolCallId: call.id,
          tool: call.name,
          args: rendered.args,
          ok: true,
          files: rendered.files,
          matches: rendered.matches,
          scannedFiles: rendered.scannedFiles,
          truncated: rendered.truncated,
          tokens: estimateTokens(rendered.content),
          durationMs: now() - t0,
        },
      };
    } catch (error) {
      const message =
        error instanceof LookupInputError || error instanceof LookupTimeout
          ? error.message
          : `lookup error: ${error instanceof Error ? error.message : String(error)}`;
      return errorResult(call, message, args, now() - t0);
    }
  };

  let results: LookupResult[];
  try {
    results = await Promise.all(calls.map((call, i) => runOne(call, i)));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  // The round budget is applied in call order, after the fact, so it never depends on which lookup finished first.
  let total = 0;
  const bounded = results.map((result) => {
    const tokens = result.evidence.tokens;
    if (total + tokens <= limits.maxTotalTokens) {
      total += tokens;
      return result;
    }
    const content = `Lookup skipped: the round's ${limits.maxTotalTokens}-token lookup budget is spent.\n`;
    const cost = estimateTokens(content);
    total += cost;
    return {
      ...result,
      content,
      isError: true,
      evidence: { ...result.evidence, ok: false, error: "lookup budget exhausted", files: [], truncated: true, tokens: cost },
    };
  });
  return { results: bounded, totalTokens: total, durationMs: now() - started };
}
