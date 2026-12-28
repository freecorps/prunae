import { parseArgs } from "node:util";
import { SEVERITIES, type Severity } from "@freecorps/prunae-core";
import { CliError } from "./errors.ts";

export const HELP = `Usage: prunae review [options]

Reviews your local changes with Prunae. Nothing is written to GitHub.

  --staged            Leave out what is not staged
  --base <ref>        Compare with where your branch left <ref> (default: HEAD)
  --exclude <glob>    Leave matching files out (repeatable)
  --dry-run           Show what would be sent, without any request
  --json              Print one JSON object
  --fail-on <level>   Lowest severity that exits with 1: ${SEVERITIES.join(", ")} (default: medium)
  --repo <owner/name> The repository on GitHub (default: from the "origin" remote)
  --yes               Send without asking the first time
  -h, --help          Show this help

Environment:
  PRUNAE_TOKEN        Access token, from Settings > Local review tokens
  PRUNAE_URL          Prunae server (default: https://prunae.dev)

Exit codes: 0 clean, 1 findings at or above --fail-on, 2 error or incomplete review.
`;

export interface ReviewOptions {
  staged: boolean;
  base?: string;
  exclude: string[];
  dryRun: boolean;
  json: boolean;
  failOn: Severity;
  repo?: string;
  yes: boolean;
}

/** The options of `prunae review`, or `null` when help was asked for. */
export function parseCommand(argv: readonly string[]): ReviewOptions | null {
  const parse = () => parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      staged: { type: "boolean", default: false },
      base: { type: "string" },
      exclude: { type: "string", multiple: true, default: [] },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      "fail-on": { type: "string", default: "medium" },
      repo: { type: "string" },
      yes: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse();
  } catch (error) {
    throw new CliError("usage", error instanceof Error ? error.message : "Invalid options.");
  }
  const { values, positionals } = parsed;
  if (values.help || argv.length === 0) return null;
  if (positionals.length !== 1 || positionals[0] !== "review") throw new CliError("usage", "Unknown command. Run `prunae --help`.");
  const failOn = SEVERITIES.find(severity => severity === values["fail-on"]);
  if (!failOn) throw new CliError("usage", `--fail-on takes one of: ${SEVERITIES.join(", ")}.`);
  if (values.repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(values.repo)) throw new CliError("usage", "--repo takes owner/name.");
  return {
    staged: values.staged, exclude: values.exclude, dryRun: values["dry-run"], json: values.json, failOn, yes: values.yes,
    ...(values.base !== undefined ? { base: values.base } : {}), ...(values.repo !== undefined ? { repo: values.repo } : {}),
  };
}
