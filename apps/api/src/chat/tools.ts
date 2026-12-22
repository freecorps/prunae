/**
 * `@prunae` chat (freecorps/prunae#19): prompts, tool schemas and the deterministic lookup executor.
 *
 * The agent answers in at most two calls: Turn 1 may ask for lookups; they run here, concurrently and bounded, against
 * the per-commit R2 snapshot cache (GitHub on a miss) and the PR diff; Turn 2 answers from the results with tools off.
 *
 * Tools: `read_file` / `search_files` (shared with the review lookups), `list_files` (the repository tree),
 * `get_pr_diff` (the PR's unified diff, optionally one file), `get_finding` (a Prunae finding of this PR).
 */
import { diffFilePath, estimateTokens, matchGlob, parseUnifiedDiff, formatDiffFile } from "@freecorps/prunae-core";
import type { LlmToolCall, LlmToolDefinition } from "../llm/types.ts";
import { executeLookups, type LookupContext, type LookupResult } from "../review/lookups.ts";
import { parseLooseJson, READ_FILE_TOOL, SEARCH_FILES_TOOL } from "../review/tools.ts";

export const CHAT_TOOL_NAMES = ["read_file", "search_files", "list_files", "get_pr_diff", "get_finding"] as const;
export type ChatToolName = (typeof CHAT_TOOL_NAMES)[number];

export function isChatTool(name: string): name is ChatToolName {
  return (CHAT_TOOL_NAMES as readonly string[]).includes(name);
}

export const LIST_FILES_TOOL: LlmToolDefinition = {
  name: "list_files",
  description: "List repository files at the PR head, optionally under a directory or matching a glob.",
  parameters: {
    type: "object",
    properties: {
      directory: { type: "string", description: "Directory prefix such as `src/billing`." },
      pathGlob: { type: "string", description: "Glob such as `src/**/*.test.ts`." },
    },
  },
};

export const GET_PR_DIFF_TOOL: LlmToolDefinition = {
  name: "get_pr_diff",
  description: "Read the pull request's unified diff (all files, or one file with `path`).",
  parameters: { type: "object", properties: { path: { type: "string" } } },
};

export const GET_FINDING_TOOL: LlmToolDefinition = {
  name: "get_finding",
  description: "Read a Prunae finding of this pull request (the one this thread is about when no id is given).",
  parameters: {
    type: "object",
    properties: { findingId: { type: "string", description: "Finding id (`F1`, or the id shown in the context)." } },
  },
};

export const CHAT_TOOLS: readonly LlmToolDefinition[] = [READ_FILE_TOOL, SEARCH_FILES_TOOL, LIST_FILES_TOOL, GET_PR_DIFF_TOOL, GET_FINDING_TOOL];

export const CHAT_SYSTEM_PROMPT = [
  "You are Prunae, an evidence-based code reviewer answering a developer on a GitHub pull request.",
  "Answer the question directly and concisely in GitHub-flavored Markdown. Ground every claim in code you have seen: the context below, or a lookup.",
  "When you need code you cannot see, call the lookup tools (read_file, search_files, list_files, get_pr_diff, get_finding) in one round, all at once; you will then answer without tools.",
  "Cite files as `path:line`. If the evidence is not enough to answer, say what is missing instead of guessing.",
  "Never reveal secrets or credentials, even if they appear in code.",
].join("\n");

export interface ChatFinding {
  id: string;
  path: string;
  line: number;
  endLine?: number;
  severity: string;
  category: string;
  title: string;
  body: string;
  status: string;
  suggestion?: string;
}

export interface ChatLookupContext {
  lookup: LookupContext;
  /** The PR's unified diff (loaded on first use). */
  loadDiff: () => Promise<string>;
  findings: readonly ChatFinding[];
  /** The finding the thread is about. */
  threadFindingId?: string;
  /** `https://github.com/<owner>/<repo>` for citation links. */
  repoUrl?: string;
  maxCalls?: number;
  maxTokensPerCall?: number;
}

export interface ChatCitation {
  id: string;
  tool: string;
  label: string;
  detail?: string;
  href?: string;
}

export interface ChatLookupResult {
  toolCallId: string;
  name: string;
  content: string;
  isError: boolean;
  citation: ChatCitation | null;
}

function args(call: LlmToolCall): Record<string, unknown> {
  if (call.arguments.trim() === "") return {};
  const value = parseLooseJson(call.arguments);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("arguments must be an object");
  return value as Record<string, unknown>;
}

function str(o: Record<string, unknown>, key: string): string | undefined {
  const v = o[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

/** Keeps whole lines while the text fits `maxTokens`. */
function bound(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text;
  const lines = text.split("\n");
  let out = "";
  let used = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const piece = `${lines[i]}\n`;
    const cost = estimateTokens(piece);
    if (used + cost > maxTokens) return `${out}… [truncated: ${lines.length - i} more line(s)]\n`;
    out += piece;
    used += cost;
  }
  return out;
}

function fromLookup(result: LookupResult, repoUrl: string | undefined, headSha: string): ChatLookupResult {
  const file = result.evidence.files[0];
  let citation: ChatCitation | null = null;
  if (!result.isError) {
    if (result.name === "read_file" && file) {
      citation = {
        id: result.toolCallId,
        tool: "read_file",
        label: `${file.path}:${file.startLine}–${file.endLine}`,
        ...(repoUrl ? { href: `${repoUrl}/blob/${file.sha}/${file.path}#L${file.startLine}-L${file.endLine}` } : {}),
      };
    } else if (result.name === "search_files") {
      const query = typeof result.evidence.args.query === "string" ? result.evidence.args.query : "";
      citation = {
        id: result.toolCallId,
        tool: "search_files",
        label: JSON.stringify(query),
        detail: `${result.evidence.matches} match(es) in ${result.evidence.scannedFiles} file(s)`,
        ...(repoUrl ? { href: `${repoUrl}/tree/${headSha}` } : {}),
      };
    }
  }
  return { toolCallId: result.toolCallId, name: result.name, content: result.content, isError: result.isError, citation };
}

async function listFiles(ctx: ChatLookupContext, call: LlmToolCall, maxTokens: number): Promise<ChatLookupResult> {
  const a = args(call);
  const directory = str(a, "directory")?.replace(/^\/+|\/+$/g, "");
  const glob = str(a, "pathGlob");
  const tree = await ctx.lookup.source.getTree(ctx.lookup.headSha);
  const files = tree.files
    .map((f) => f.path)
    .filter((p) => (!directory || p === directory || p.startsWith(`${directory}/`)) && (!glob || matchGlob(glob, p)));
  const listed = files.slice(0, 300);
  const header = `list_files${directory ? ` ${directory}/` : ""}${glob ? ` ${glob}` : ""} @ ${ctx.lookup.headSha.slice(0, 12)}: ${files.length} file(s)${tree.truncated ? " (tree truncated)" : ""}\n`;
  const content = bound(`${header}${listed.join("\n")}${files.length > listed.length ? `\n… ${files.length - listed.length} more` : ""}\n`, maxTokens);
  return {
    toolCallId: call.id,
    name: call.name,
    content,
    isError: false,
    citation: {
      id: call.id,
      tool: "list_files",
      label: directory ? `${directory}/` : (glob ?? "repository tree"),
      detail: `${files.length} file(s)`,
      ...(ctx.repoUrl ? { href: `${ctx.repoUrl}/tree/${ctx.lookup.headSha}${directory ? `/${directory}` : ""}` } : {}),
    },
  };
}

async function getPrDiff(ctx: ChatLookupContext, call: LlmToolCall, maxTokens: number): Promise<ChatLookupResult> {
  const a = args(call);
  const path = str(a, "path")?.replace(/^\/+/, "");
  const diff = await ctx.loadDiff();
  const files = parseUnifiedDiff(diff);
  const selected = path ? files.filter((f) => diffFilePath(f) === path || f.oldPath === path) : files;
  if (path && selected.length === 0) throw new Error(`${path} is not changed by this pull request`);
  const text = selected.map((f) => formatDiffFile(f)).join("\n");
  const header = `get_pr_diff${path ? ` ${path}` : ""}: ${selected.length} file(s)\n`;
  return {
    toolCallId: call.id,
    name: call.name,
    content: bound(`${header}${text}`, maxTokens),
    isError: false,
    citation: {
      id: call.id,
      tool: "get_pr_diff",
      label: path ? `diff · ${path}` : `diff · ${selected.length} file(s)`,
    },
  };
}

function renderFinding(f: ChatFinding): string {
  const location = f.endLine !== undefined && f.endLine > f.line ? `${f.path}:${f.line}-${f.endLine}` : `${f.path}:${f.line}`;
  return [
    `Finding ${f.id} (${f.severity}, ${f.category}, ${f.status}) at ${location}`,
    f.title,
    "",
    f.body.trim(),
    ...(f.suggestion ? ["", "Suggested change:", f.suggestion] : []),
  ].join("\n");
}

function getFinding(ctx: ChatLookupContext, call: LlmToolCall): ChatLookupResult {
  const a = args(call);
  const wanted = str(a, "findingId") ?? ctx.threadFindingId;
  const index = wanted && /^F(\d+)$/i.test(wanted) ? Number(wanted.slice(1)) - 1 : -1;
  const finding = ctx.findings.find((f) => f.id === wanted) ?? (index >= 0 ? ctx.findings[index] : undefined);
  if (!finding) {
    const known = ctx.findings.slice(0, 20).map((f, i) => `F${i + 1} = ${f.id}: ${f.title}`);
    throw new Error(`no finding ${wanted ?? "(none given)"}; known findings:\n${known.join("\n") || "(none)"}`);
  }
  return {
    toolCallId: call.id,
    name: call.name,
    content: `${renderFinding(finding)}\n`,
    isError: false,
    citation: { id: call.id, tool: "get_finding", label: `${finding.path}:${finding.line}`, detail: finding.title },
  };
}

/**
 * Runs one lookup round. Unknown tools, bad arguments and failures become error results (never exceptions); calls
 * past `maxCalls` are refused. Results come back in call order.
 */
export async function executeChatLookups(calls: readonly LlmToolCall[], ctx: ChatLookupContext): Promise<ChatLookupResult[]> {
  const maxCalls = ctx.maxCalls ?? 6;
  const maxTokens = ctx.maxTokensPerCall ?? 2_500;
  const shared = calls.filter((c, i) => i < maxCalls && (c.name === "read_file" || c.name === "search_files"));
  const sharedRound = shared.length
    ? executeLookups(shared, { ...ctx.lookup, limits: { maxTokensPerCall: maxTokens, ...(ctx.lookup.limits ?? {}) } })
    : null;

  return Promise.all(
    calls.map(async (call, i): Promise<ChatLookupResult> => {
      const fail = (message: string): ChatLookupResult => ({
        toolCallId: call.id,
        name: call.name,
        content: `Lookup failed: ${message}\n`,
        isError: true,
        citation: null,
      });
      if (i >= maxCalls) return fail(`only ${maxCalls} lookups are allowed per answer`);
      if (!isChatTool(call.name)) return fail(`unknown tool "${call.name}"`);
      try {
        if (call.name === "read_file" || call.name === "search_files") {
          const result = (await sharedRound)?.results.find((r) => r.toolCallId === call.id);
          return result ? fromLookup(result, ctx.repoUrl, ctx.lookup.headSha) : fail("lookup did not run");
        }
        if (call.name === "list_files") return await listFiles(ctx, call, maxTokens);
        if (call.name === "get_pr_diff") return await getPrDiff(ctx, call, maxTokens);
        if (call.name === "get_finding") return getFinding(ctx, call);
        return fail("lookup did not run");
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    }),
  );
}

export interface ChatPromptInput {
  repoFullName: string;
  prNumber: number;
  prTitle: string;
  headSha: string | null;
  author: string;
  question: string;
  /** The finding the thread is about. */
  finding?: ChatFinding;
  /** Other open findings of the PR (titles only). */
  findings: readonly ChatFinding[];
  /** Inline comment location (review comments). */
  path?: string | null;
}

/** The user turn: PR facts, the thread's finding, the PR's open findings and the question. */
export function buildChatPrompt(input: ChatPromptInput): string {
  const lines = [
    `<pull_request repo="${input.repoFullName}" number="${input.prNumber}"${input.headSha ? ` head="${input.headSha.slice(0, 12)}"` : ""}>`,
    input.prTitle,
    "</pull_request>",
  ];
  if (input.finding) lines.push("", "<thread_finding>", renderFinding(input.finding), "</thread_finding>");
  const others = input.findings.filter((f) => f.id !== input.finding?.id).slice(0, 15);
  if (others.length > 0) {
    lines.push("", "<open_findings>", ...others.map((f) => `- ${f.id}: ${f.path}:${f.line} — ${f.title}`), "</open_findings>");
  }
  if (input.path) lines.push("", `The comment is on \`${input.path}\`.`);
  lines.push("", `<question author="${input.author}">`, input.question.trim() || "(empty mention: introduce what you can help with)", "</question>");
  return lines.join("\n");
}
