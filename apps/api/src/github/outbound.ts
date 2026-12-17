/**
 * The posting boundary: nothing Prunae writes to GitHub may carry raw tool-call markup.
 *
 * Model output reaches GitHub along many paths (review bodies, inline comments, check-run summaries, thread replies,
 * chat answers, autofix notes). Every stage already routes its model output through tool-call recovery; this guard is
 * the last line, applied to the adapter itself so no path can forget it. Markup quoted inside code is left alone (a
 * finding about a parser may legitimately quote it).
 */
import { hasToolMarkup, stripToolMarkup } from "../llm/textToolCalls.ts";
import type { CreateReviewCommentInput } from "./client.ts";
import type { CheckRunOutput, CreateCheckRunInput, SubmitReviewInput, UpdateCheckRunInput } from "./types.ts";

/** Posted in place of a text that held nothing but tool-call markup. */
export const UNREADABLE_ANSWER = "_Prunae's answer could not be read (the model replied with raw tool-call markup). Please ask again._";

/** `text` without raw tool-call markup; a text that was only markup becomes `UNREADABLE_ANSWER`. */
export function sanitizeOutboundText(text: string): string {
  if (!hasToolMarkup(text)) return text;
  const clean = stripToolMarkup(text);
  return clean.trim() === "" ? UNREADABLE_ANSWER : clean;
}

function sanitizeOutput<T extends CheckRunOutput | undefined>(output: T): T {
  if (!output) return output;
  const out: CheckRunOutput = { ...output, title: sanitizeOutboundText(output.title), summary: sanitizeOutboundText(output.summary) };
  if (output.text !== undefined) out.text = sanitizeOutboundText(output.text);
  if (output.annotations) {
    out.annotations = output.annotations.map((a) => ({
      ...a,
      message: sanitizeOutboundText(a.message),
      ...(a.title !== undefined ? { title: sanitizeOutboundText(a.title) } : {}),
    }));
  }
  return out as T;
}

type Sanitizer = (args: unknown[]) => unknown[];

const withText = (index: number): Sanitizer => (args) => args.map((a, i) => (i === index && typeof a === "string" ? sanitizeOutboundText(a) : a));

const SANITIZERS: Readonly<Record<string, Sanitizer>> = {
  // (owner, repo, issueNumber, body)
  createIssueComment: withText(3),
  // (owner, repo, commentId, body)
  updateIssueComment: withText(3),
  // (owner, repo, pullNumber, commentId, body)
  replyToReviewComment: withText(4),
  // (owner, repo, pullNumber, input)
  submitPullRequestReview: (args) =>
    args.map((a, i) => {
      if (i !== 3 || typeof a !== "object" || a === null) return a;
      const input = a as SubmitReviewInput;
      return {
        ...input,
        ...(input.body !== undefined ? { body: sanitizeOutboundText(input.body) } : {}),
        ...(input.comments ? { comments: input.comments.map((c) => ({ ...c, body: sanitizeOutboundText(c.body) })) } : {}),
      } satisfies SubmitReviewInput;
    }),
  // (owner, repo, pullNumber, input)
  createReviewComment: (args) =>
    args.map((a, i) =>
      i === 3 && typeof a === "object" && a !== null
        ? ({ ...(a as CreateReviewCommentInput), body: sanitizeOutboundText((a as CreateReviewCommentInput).body) } satisfies CreateReviewCommentInput)
        : a,
    ),
  // (owner, repo, input)
  createCheckRun: (args) =>
    args.map((a, i) => {
      if (i !== 2 || typeof a !== "object" || a === null) return a;
      const input = a as CreateCheckRunInput;
      return input.output ? { ...input, output: sanitizeOutput(input.output) } : input;
    }),
  // (owner, repo, checkRunId, input)
  updateCheckRun: (args) =>
    args.map((a, i) => {
      if (i !== 3 || typeof a !== "object" || a === null) return a;
      const input = a as UpdateCheckRunInput;
      return input.output ? { ...input, output: sanitizeOutput(input.output) } : input;
    }),
};

const GUARDED = Symbol.for("prunae.github.outbound-guard");

/**
 * The same adapter with every posting method sanitizing its text first. Works for the real client (methods on its
 * prototype, private fields included) and for plain-object adapters; guarding twice is a no-op.
 */
export function guardOutbound<T extends object>(github: T): T {
  if ((github as { [GUARDED]?: boolean })[GUARDED]) return github;
  return new Proxy(github, {
    get(target, prop) {
      if (prop === GUARDED) return true;
      const value: unknown = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      const sanitize = typeof prop === "string" ? SANITIZERS[prop] : undefined;
      const method = value as (...args: unknown[]) => unknown;
      return sanitize ? (...args: unknown[]) => method.apply(target, sanitize(args)) : method.bind(target);
    },
  });
}
