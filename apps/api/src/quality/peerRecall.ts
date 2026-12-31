/**
 * Peer recall (freecorps/prunae#25).
 *
 * After a PR merges, the issues other reviewers raised on it, and that led to a code change, are checked against what
 * Prunae said on the same PR (`scorePeerRecall` in `@freecorps/prunae-core`). Sources:
 *
 * - peer review bots (`<name>[bot]` inline comments),
 * - human reviewers (inline comments),
 * - post-merge bugfix hunks (recorded by tooling through `quality:recordPeerComments`, kind `bugfix`).
 *
 * A comment "led to a code change" when GitHub marks it outdated (the commented line changed in a later push of the
 * same PR) or when the recorder says so. Every genuine miss feeds a positive `learnedRules` proposal ("flag X in Y"),
 * `pending` and inactive until a human approves it: a deterministic draft at once, rewritten by a non-thinking
 * `rule_extraction` call when the repository has a model.
 */
import { inferPeerSeverity, type PeerSourceKind, type Severity } from "@freecorps/prunae-core";
import { isPrunaeBot } from "../github/mentions.ts";
import { directoryGlob, RULE_MAX_LENGTH, type DraftMessage, type RuleDraft } from "../rules/draft.ts";
import { redactText } from "../review/trace.ts";

/** A peer issue as `recordPeerComments` takes it. */
export interface PeerCommentInput {
  source: string;
  sourceKind: PeerSourceKind;
  sourceCommentId: string;
  author?: string;
  path: string;
  line: number;
  summary: string;
  severity?: Severity;
  category?: string;
  ledToCodeChange: boolean;
}

/** The fields of a GitHub pull-request review comment the collector reads. */
export interface GitHubPeerComment {
  id: number;
  body: string;
  path: string;
  line: number | null;
  originalLine: number | null;
  inReplyToId: number | null;
  author: { login: string; type: string } | null;
}

export const HUMAN_SOURCE = "Human reviewers";
export const BUGFIX_SOURCE = "Post-merge bugfixes";

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The shortest summary that says anything. */
const MIN_SUMMARY_LENGTH = 8;
const COLLAPSED = /<details>[\s\S]*?<\/details>/gi;
/** GitHub's formatting tags. Other angle brackets, such as `Map<string, number>`, are the comment's own text. */
const FORMATTING_TAG = /<\/?(?:a|b|blockquote|br|code|details|div|em|h[1-6]|hr|i|img|kbd|li|ol|p|picture|pre|source|span|strong|sub|summary|sup|table|tbody|td|th|thead|tr|ul)(?:\s[^<>]*)?\/?>/gi;

/**
 * A comment body without quoted replies, suggestion blocks, collapsed sections and HTML comments, as one line. Some bots
 * put the whole comment in a collapsed section: with nothing else but a line label, its text is kept.
 */
export function summarizeCommentBody(body: string, max = 400): string {
  const visible = body.replace(/<!--[\s\S]*?-->/g, " ").replace(/```suggestion[\s\S]*?```/g, " ");
  const plain = (text: string) =>
    text
      .split("\n")
      .filter((line) => !line.trimStart().startsWith(">"))
      .join(" ")
      .replace(/[*_`#]+/g, "")
      .replace(/\s+/g, " ")
      .trim();
  let text = plain(visible.replace(COLLAPSED, " "));
  if (text.replace(/^lines? \d+(?:\s*[-–]\s*\d+)?:?\s*/i, "").length < MIN_SUMMARY_LENGTH) {
    // `<sub>` is the bot's footer ("Was this helpful?").
    text = plain(visible.replace(/<sub>[\s\S]*?<\/sub>/gi, " ").replace(FORMATTING_TAG, " "));
  }
  return clip(redactText(text), max);
}

/**
 * Root inline comments of other reviewers on a PR, as peer issues. Prunae's own comments and replies are skipped; an
 * outdated comment (`line: null`, the code under it changed) counts as having led to a code change.
 */
export function peerCommentsFromGitHub(comments: readonly GitHubPeerComment[]): PeerCommentInput[] {
  const out: PeerCommentInput[] = [];
  for (const c of comments) {
    const login = c.author?.login ?? "";
    if (c.inReplyToId !== null || login === "" || isPrunaeBot(login)) continue;
    const line = c.line ?? c.originalLine;
    if (line === null || line <= 0) continue;
    const summary = summarizeCommentBody(c.body);
    if (summary.length < MIN_SUMMARY_LENGTH) continue;
    const bot = c.author?.type === "Bot" || login.endsWith("[bot]");
    out.push({
      source: bot ? login : HUMAN_SOURCE,
      sourceKind: bot ? "bot" : "human",
      sourceCommentId: `gh:${c.id}`,
      author: login,
      path: c.path,
      line,
      summary,
      ledToCodeChange: c.line === null,
    });
  }
  return out;
}

/** Stable id of a source (the report's `sourceId`). */
export function sourceId(source: string, kind: PeerSourceKind): string {
  if (kind === "bugfix") return "bugfix";
  if (kind === "human") return "human";
  const slug = source.toLowerCase().replace(/\[bot\]$/, "").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return `bot_${slug || "unknown"}`;
}

/** Severity of a stored peer issue. */
export function peerSeverity(entry: { severity?: Severity; summary: string }): Severity {
  return inferPeerSeverity({ ...(entry.severity !== undefined ? { severity: entry.severity } : {}), body: entry.summary });
}

/** Misses at least this severe propose a rule (nits and info never do). */
export function proposesRule(severity: Severity): boolean {
  return severity !== "info";
}

export interface PeerMissForRule {
  path: string;
  line: number;
  summary: string;
  source: string;
  sourceKind: PeerSourceKind;
  severity: Severity;
  category?: string;
}

/** The scope a miss suggests for its rule: its directory, else the whole repository. */
export function proposalScope(path: string): string | undefined {
  return directoryGlob(path.trim().replace(/^\.?\/+/, ""));
}

function sourcePhrase(miss: Pick<PeerMissForRule, "source" | "sourceKind">): string {
  return miss.sourceKind === "bugfix" ? "a post-merge bugfix" : miss.sourceKind === "human" ? "a human reviewer" : miss.source;
}

/** The positive rule written before (or without) the model. */
export function deterministicPeerRuleDraft(miss: PeerMissForRule, repoFullName: string | undefined, prNumber: number): RuleDraft {
  const glob = proposalScope(miss.path);
  const rule = clip(
    `Flag issues like "${clip(miss.summary, 200)}" ${glob ? `in ${glob}` : "in this repository"}: ${sourcePhrase(miss)} caught this and it led to a code change, so check for it explicitly.`,
    RULE_MAX_LENGTH,
  );
  return {
    rule,
    ...(glob ? { pathGlob: glob } : {}),
    rationale: clip(`Peer-recall miss (${miss.severity}) at ${miss.path}:${miss.line} on ${repoFullName ?? "the repository"}#${prNumber}, raised by ${sourcePhrase(miss)}.`, 400),
  };
}

export const PEER_RULE_DRAFT_SYSTEM_PROMPT = [
  "You turn a defect that a code reviewer missed (another reviewer or a later bugfix caught it, and it led to a code change) into one concise, scoped review rule for future reviews of this repository.",
  "The rule tells the reviewer what TO look for and flag, in one or two sentences, generalized beyond this one PR.",
  'Answer with JSON only: {"rule": string, "pathGlob": string | null, "rationale": string}. pathGlob is a repository-relative glob such as "src/billing/**", or null when the rule applies everywhere.',
].join("\n");

export function peerRuleDraftMessages(misses: readonly PeerMissForRule[]): DraftMessage[] {
  return [
    { role: "system", content: PEER_RULE_DRAFT_SYSTEM_PROMPT },
    {
      role: "user",
      content: misses
        .slice(0, 5)
        .map(
          (m) =>
            `<missed_issue path="${m.path}" line="${m.line}" severity="${m.severity}" source="${sourcePhrase(m)}"${m.category ? ` category="${m.category}"` : ""}>\n${clip(m.summary, 1_200)}\n</missed_issue>`,
        )
        .join("\n\n"),
    },
  ];
}
