import { checkLocalDiff, SEVERITIES, type LocalReviewResult, type Severity } from "@freecorps/prunae-core";
import { LocalReviewApi, readToken, serverOrigin } from "./api.ts";
import { HELP, parseCommand, type ReviewOptions } from "./args.ts";
import { hasAgreed, rememberAgreement } from "./consent.ts";
import { CliError } from "./errors.ts";
import { findRepository, findRoot, readChanges } from "./git.ts";
import { describeChanges, plain, renderResult } from "./output.ts";

export type ExitCode = 0 | 1 | 2;

export interface CliHost {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Results. */
  out: (text: string) => void;
  /** Progress, explanations and errors. */
  err: (text: string) => void;
  /** Asks a yes/no question; absent when nobody can answer. */
  confirm?: (question: string, signal: AbortSignal) => Promise<boolean>;
  /** Aborts when the person interrupts the command. */
  signal: AbortSignal;
  pollMs?: number;
}

/** Longest a review can take on the server, with room to spare. */
const FOLLOW_MS = 35 * 60_000;

const FAILURES: Record<string, string> = {
  model_unavailable: "The model did not answer.",
  github_unavailable: "Prunae could not read the repository on GitHub.",
  nothing_to_review: "The repository's settings leave nothing to review in these changes.",
  disabled: "Local reviews were turned off for this repository.",
  timed_out: "The review took too long.",
  token_revoked: "The access token was revoked.",
};

/** An incomplete review is never clean, whatever it found. */
export function exitCodeOf(result: LocalReviewResult, failOn: Severity): ExitCode {
  if (result.coverage !== "complete") return 2;
  const limit = SEVERITIES.indexOf(failOn);
  return result.findings.some(finding => SEVERITIES.indexOf(finding.severity) <= limit) ? 1 : 0;
}

async function review(options: ReviewOptions, host: CliHost): Promise<ExitCode> {
  const { signal } = host;
  const say = (text: string) => host.err(`${text}\n`);
  const finish = (exitCode: ExitCode, status: string, text: string, data: Record<string, unknown> = {}): ExitCode => {
    host.out(options.json ? `${JSON.stringify({ version: 1, status, exitCode, ...data })}\n` : `${text}\n`);
    return exitCode;
  };

  const origin = serverOrigin(host.env.PRUNAE_URL);
  const root = await findRoot(host.cwd);
  const repository = options.repo ?? await findRepository(root);
  const changes = await readChanges(root, options);
  const { baseSha, files, leftOut, unusedExcludes, untracked, diff } = changes;
  const bytes = Buffer.byteLength(diff);
  const destination = `${origin} (${repository})`;
  const plan = { repository, destination: origin, baseSha, bytes, files, leftOut, unusedExcludes, untracked };
  if (files.length === 0 && leftOut.length === 0) {
    return finish(0, "no_changes", `No changes to review.${untracked > 0 ? ` ${untracked} file(s) are not tracked by Git; use git add to include them.` : ""}`, plan);
  }

  const summary = describeChanges(changes, bytes, destination);
  const checked = checkLocalDiff(diff);
  if (!checked.ok) {
    say(summary);
    for (const secret of checked.secrets ?? []) say(plain(`  ${secret.path}${secret.line !== undefined ? `:${secret.line}` : ""}  ${secret.what}`));
    const message = checked.code === "secrets_detected" ? "Possible credentials in the changes above. Remove them, or leave the files out with --exclude."
      : checked.code === "empty_diff" ? "Every changed file was left out, so there is nothing to review." : checked.message;
    return finish(2, "blocked", `Nothing was sent. ${message}`, { ...plan, error: { code: checked.code, message }, ...(checked.secrets ? { secrets: checked.secrets } : {}) });
  }
  if (options.dryRun) return finish(0, "dry_run", `${summary}\n\nDry run: nothing was sent.`, plan);

  const token = readToken(host.env.PRUNAE_TOKEN);
  say(summary);
  if (!options.yes && !await hasAgreed(host.env, destination)) {
    say("\nThe changes above, with a few lines around them, will be sent to this server and to the AI model your organization set up in it. "
      + "The server deletes them within 24 hours. Untracked and left out files stay on this computer.");
    if (!host.confirm) throw new CliError("not_confirmed", "Run it once in a terminal to agree, or pass --yes. Nothing was sent.");
    const agreed = await host.confirm("Send them?", signal);
    signal.throwIfAborted();
    if (!agreed) throw new CliError("not_confirmed", "Nothing was sent.");
    await rememberAgreement(host.env, destination);
  }
  signal.throwIfAborted();

  const api = new LocalReviewApi(origin, repository, token);
  // Not interrupted halfway: without the answer there would be no ID to cancel.
  const id = await api.submit(baseSha, diff);
  say("\nSent. Waiting for the review. Press Ctrl+C to cancel it.");
  let shown = "";
  try {
    const state = await api.follow(id, {
      signal, intervalMs: host.pollMs ?? 3_000, limitMs: FOLLOW_MS,
      onState: ({ status, phase }) => {
        const now = status === "running" ? (phase === "verifying" ? "Checking the findings…" : "Reviewing…") : "Queued…";
        if (now !== shown) say(shown = now);
      },
    });
    if (state.status !== "completed" || !state.result) {
      const code = state.error ?? state.status;
      const message = Object.hasOwn(FAILURES, code) ? FAILURES[code]! : state.status === "canceled" ? "The review was canceled." : "The review failed.";
      throw new CliError(code, message);
    }
    return finish(exitCodeOf(state.result, options.failOn), "completed", renderResult(state.result), { ...plan, id, result: state.result });
  } catch (error) {
    if (!signal.aborted) throw error;
    try {
      await api.cancel(id);
    } catch {
      throw new CliError("canceled", "Interrupted, but the review could not be canceled on the server. It will end and be deleted on its own.");
    }
    throw new CliError("canceled", "The review was canceled.");
  }
}

export async function run(argv: readonly string[], host: CliHost): Promise<ExitCode> {
  try {
    const options = parseCommand(argv);
    if (!options) {
      host.out(HELP);
      return 0;
    }
    return await review(options, host);
  } catch (error) {
    const known = error instanceof CliError ? error
      : host.signal.aborted ? new CliError("canceled", "Canceled. Nothing was sent.") : new CliError("internal_error", "Something went wrong.");
    if (argv.includes("--json")) host.out(`${JSON.stringify({ version: 1, status: "error", exitCode: 2, error: { code: known.code, message: known.message } })}\n`);
    else host.err(`${plain(known.message)}\n`);
    return 2;
  }
}
