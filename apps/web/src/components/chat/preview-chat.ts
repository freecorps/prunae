import { findingLocation } from "@/components/reviews/format";
import type { FindingRow } from "@/components/reviews/types";
import type { ChatCitation, ChatCode, ChatMessage, ChatTarget, ChatThread } from "@/lib/use-chat-data";

/**
 * The preview workspace's `@prunae`: a scripted agent that answers from the preview review's findings, shows its
 * reasoning, cites the lookups it "ran" and streams the answer in chunks, so the playground behaves like the real
 * thing without a backend.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;

export interface ScriptedAnswer {
  reasoning: string;
  text: string;
  citations: ChatCitation[];
  code?: ChatCode;
}

function blobUrl(target: ChatTarget, path: string, line?: number): string {
  return `https://github.com/${target.repoFullName}/blob/HEAD/${path}${line ? `#L${line}` : ""}`;
}

function cite(target: ChatTarget, finding: FindingRow, index: number): ChatCitation {
  const end = finding.endLine ?? finding.line + 12;
  return {
    id: `c_${finding.id}_${index}`,
    tool: "read_file",
    label: `${finding.path}:${finding.line}–${end}`,
    detail: finding.title,
    href: blobUrl(target, finding.path, finding.line),
  };
}

function diffCitation(target: ChatTarget, files: number): ChatCitation {
  return {
    id: `c_diff_${target.prNumber}`,
    tool: "get_pr_diff",
    label: `#${target.prNumber} · ${files} ${files === 1 ? "file" : "files"}`,
    detail: "Unified diff against the merge base",
    href: `https://github.com/${target.repoFullName}/pull/${target.prNumber}/files`,
  };
}

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4 } as const;

function ranked(findings: readonly FindingRow[]): FindingRow[] {
  return findings
    .filter((f) => f.critiqueGrade !== "dismissed" && f.status !== "dismissed")
    .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || b.confidence - a.confidence);
}

/** Picks a scripted answer for `question` about `target`, grounded in the review's findings when there are any. */
export function scriptAnswer(question: string, target: ChatTarget, findings: readonly FindingRow[]): ScriptedAnswer {
  const q = question.toLowerCase();
  const top = ranked(findings);
  const files = new Set(findings.map((f) => f.path)).size || 3;
  const lead = top[0];

  if (/test|coverage|regress/.test(q)) {
    const subject = lead ? `\`${lead.path.split("/").at(-1)}\`` : "the changed module";
    return {
      reasoning: `Looking for existing tests that exercise ${subject}. Searching the repo for the test helpers, then checking which branch of the change no test reaches.`,
      text: [
        `No test covers the path that matters most in #${target.prNumber}.`,
        "",
        lead
          ? `**${lead.title}** (\`${findingLocation(lead)}\`) only shows up when the object is evicted between two steps, and the suite never does that.`
          : "The new branch only runs after a reconnect, and the suite never reconnects.",
        "",
        "Add one focused test:",
        "",
        "1. Start the flow and stop after the first step.",
        "2. Force the eviction (drop the in-memory instance).",
        "3. Resume and assert the cursor continues where it stopped, not from zero.",
      ].join("\n"),
      citations: [
        {
          id: `c_search_${target.prNumber}`,
          tool: "search_repo",
          label: '"evict" in **/*.test.ts',
          detail: "2 matches, none in the changed package",
        },
        ...top.slice(0, 1).map((f, i) => cite(target, f, i)),
      ],
      code: {
        language: "typescript",
        path: "test/resume.test.ts",
        code: [
          'it("resumes from the journal cursor after eviction", async () => {',
          "  const flow = await startFlow(env, { steps: 3 });",
          "  await flow.runUntil(1);",
          "  await evict(flow.id);",
          "  const resumed = await resumeFlow(env, flow.id);",
          "  expect(resumed.cursor).toBe(1);",
          "});",
        ].join("\n"),
      },
    };
  }

  if (/fix|patch|suggest|how (do|should|would)|change/.test(q)) {
    const finding = lead;
    return {
      reasoning: finding
        ? `Reading ${finding.path} around line ${finding.line} to see what the finding points at, then the call sites, so the fix doesn't move the problem.`
        : "Reading the diff to find the smallest change that addresses the concern.",
      text: finding
        ? [
            `The smallest safe fix for **${finding.title}** is to move the read after the guard, so a resumed run can never observe the stale value.`,
            "",
            `It is a two-line change in \`${finding.path}\`; nothing else calls this path, so no other file needs to move.`,
          ].join("\n")
        : "The change reads well. If you want a hardening pass, guard the early return so a missing value fails loudly instead of silently skipping.",
      citations: finding ? [cite(target, finding, 0), diffCitation(target, files)] : [diffCitation(target, files)],
      code: {
        language: "diff",
        ...(finding ? { path: finding.path } : {}),
        code: [
          "@@ resume(id) @@",
          "-  const cursor = await this.journal.cursor();",
          "   await this.fence.acquire(id);",
          "+  const cursor = await this.journal.cursor();",
          "   return this.replayFrom(cursor);",
        ].join("\n"),
      },
    };
  }

  if (/block|merge|risk|ship|safe|approve/.test(q)) {
    const blocking = top.filter((f) => f.severity === "critical" || f.severity === "high");
    return {
      reasoning: `Weighing the ${top.length} open findings by severity and critique grade, and checking whether any of them is proven against the code rather than inferred.`,
      text:
        blocking.length > 0
          ? [
              `**Not yet.** ${blocking.length === 1 ? "One finding blocks" : `${blocking.length} findings block`} the merge:`,
              "",
              ...blocking.slice(0, 3).map((f) => `- **${f.title}** — \`${findingLocation(f)}\` (${f.severity})`),
              "",
              top.length > blocking.length
                ? `The other ${top.length - blocking.length} are follow-ups and can land after.`
                : "Everything else in the PR is fine.",
            ].join("\n")
          : top.length > 0
            ? `**Yes.** The ${top.length} remaining findings are low severity follow-ups; none blocks the merge.`
            : "**Yes.** The review found nothing that blocks the merge.",
      citations: [diffCitation(target, files), ...blocking.slice(0, 2).map((f, i) => cite(target, f, i))],
    };
  }

  // Walkthrough / default.
  return {
    reasoning: `Reading the PR diff (${files} files) and the review's findings to explain what changed and where the risk sits.`,
    text: [
      `**${target.prTitle}**`,
      "",
      `This PR touches ${files} ${files === 1 ? "file" : "files"} in \`${target.repoFullName}\`.`,
      lead
        ? `The part worth your attention is \`${lead.path}\`: ${lead.title.charAt(0).toLowerCase()}${lead.title.slice(1)}.`
        : "The change is contained and the review raised nothing that needs action.",
      "",
      "Ask me for a fix, the tests to add, or whether it is safe to merge.",
    ].join("\n"),
    citations: [diffCitation(target, files), ...top.slice(0, 2).map((f, i) => cite(target, f, i))],
  };
}

/* -------------------------------------------------------------------------------------------------------------------
 * Streaming
 * ----------------------------------------------------------------------------------------------------------------- */

/** Splits text into word-group chunks (whitespace preserved), so joined chunks equal the input. */
export function chunkText(text: string, wordsPerChunk: number): string[] {
  const tokens = text.match(/\S+\s*/g) ?? [];
  const leading = text.match(/^\s*/)?.[0] ?? "";
  const chunks: string[] = [];
  for (let i = 0; i < tokens.length; i += wordsPerChunk) {
    chunks.push(tokens.slice(i, i + wordsPerChunk).join(""));
  }
  if (chunks.length > 0 && leading) chunks[0] = leading + chunks[0];
  return chunks.length > 0 ? chunks : [text];
}

/* -------------------------------------------------------------------------------------------------------------------
 * Seed threads
 * ----------------------------------------------------------------------------------------------------------------- */

export function createPreviewThreads(now: number): ChatThread[] {
  const ember: ChatTarget = {
    repoFullName: "freecorps/ember",
    prNumber: 318,
    prTitle: "fix(workflows): resume step after DO eviction loses journal cursor",
    reviewId: "rev_ember_318",
  };
  const message = (m: Omit<ChatMessage, "status"> & { status?: ChatMessage["status"] }): ChatMessage => ({
    status: "done",
    ...m,
  });
  return [
    {
      id: "thread_ember_318",
      ...ember,
      updatedAt: now - 2 * HOUR,
      messages: [
        message({
          id: "m_1",
          role: "user",
          text: "@prunae why is the journal cursor finding marked proven?",
          createdAt: now - 2 * HOUR - 3 * MIN,
        }),
        message({
          id: "m_2",
          role: "assistant",
          createdAt: now - 2 * HOUR - 2 * MIN,
          reasoning:
            "Reading journal.ts around the cursor read and replay.ts where resume calls it, then checking whether the eviction fence is acquired before or after.",
          reasoningMs: 4200,
          text: [
            "The critique verified it against the code, not just the diff:",
            "",
            "- `resume()` reads `journal.cursor()` **before** `fence.acquire()`.",
            "- A second instance woken by the same alarm can advance the cursor in between.",
            "- `replay.ts` then replays from the stale value, so the step runs twice.",
            "",
            "That ordering is visible in both files, which is what makes it *proven* rather than *likely*.",
          ].join("\n"),
          citations: [
            {
              id: "c_seed_1",
              tool: "read_file",
              label: "packages/workflows/src/journal.ts:40–72",
              detail: "cursor() and the fence",
              href: "https://github.com/freecorps/ember/blob/HEAD/packages/workflows/src/journal.ts#L40",
            },
            {
              id: "c_seed_2",
              tool: "read_file",
              label: "packages/workflows/src/replay.ts:12–30",
              detail: "resume → replayFrom",
              href: "https://github.com/freecorps/ember/blob/HEAD/packages/workflows/src/replay.ts#L12",
            },
          ],
        }),
      ],
    },
  ];
}
