#!/usr/bin/env bun
/**
 * Offline freecorps eval (see docs/EVAL.md).
 *
 *   bun run eval build   [--only repo#pr,...] [--labels dir] [--out dir]
 *   bun run eval stats   [--fixtures dir]
 *   bun run eval run     [--repeat N] [--only repo#pr,...] [--limit N] [--concurrency N] [--tolerance N] [--judge llm|proximity]
 *                        [--review-reasoning none|low|medium|high] [--verify-reasoning none|low|medium|high] [--model id]
 *                        [--label name] [--stub] [--cache-only] [--no-cache] [--real-clock] [--drafts-only] [--max-calls N] [--max-usd X]
 *                        [--passes auto|logic,state,…] [--max-passes N] [--pass-budget N] [--lookup-rounds N] [--samples N]
 *                        [--intent-pass on|off] [--fix-regression-pass on|off] [--part-tokens N] [--max-verified-drafts N]
 *   bun run eval score   <runDir> [--tolerance N] [--judge llm|proximity] [--cache-only]
 *   bun run eval compare <runA> <runB>
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { CONCERN_PASSES, type ConcernPass } from "@freecorps/prunae-core";
import type { GenerationSettings } from "../src/review/focus.ts";
import { buildLabelFile } from "./lib/build.ts";
import { endpointFromEnv, describeEndpoint, parseReasoning, scrub } from "./lib/endpoint.ts";
import { FIXTURES_DIR, LABELS_DIR, RESULTS_DIR, fixtureFileName, loadFixtures, loadLabelFiles, writeFixture } from "./lib/io.ts";
import { compareRuns, datasetStats, renderStats } from "./lib/report.ts";
import { runEval, scoreRunDir } from "./lib/run.ts";
import { oracleStub } from "./lib/stub.ts";

interface Args {
  positional: string[];
  flags: Map<string, string>;
}

/** Flags that never take a value, so `score --cache-only <runDir>` keeps the run directory positional. */
const BOOLEAN_FLAGS = new Set(["stub", "cache-only", "no-cache", "real-clock", "drafts-only"]);

function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split("=", 2) as [string, string | undefined];
    const next = argv[i + 1];
    if (inline !== undefined) flags.set(name, inline);
    else if (BOOLEAN_FLAGS.has(name)) flags.set(name, "true");
    else if (next !== undefined && !next.startsWith("--")) flags.set(name, (i++, next));
    else flags.set(name, "true");
  }
  return { positional, flags };
}

function intFlag(args: Args, name: string): number | undefined {
  const raw = args.flags.get(name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a non-negative integer`);
  return n;
}

function positive(n: number, flag: string): number {
  if (n < 1) throw new Error(`${flag} must be at least 1`);
  return n;
}

function usdFlag(args: Args, name: string): number | undefined {
  const raw = args.flags.get(name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  // A malformed cap must not silently disable the spend limit.
  if (raw.trim() === "" || !Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number of USD`);
  return n;
}

function listFlag(args: Args, name: string): Set<string> | undefined {
  const raw = args.flags.get(name);
  return raw ? new Set(raw.split(",").map((s) => s.trim().replace(/^freecorps\//, "").replace("/", "#")).filter(Boolean)) : undefined;
}

/** `--passes logic,state|auto --max-passes N --pass-budget N --lookup-rounds N --samples N --intent-pass on|off --fix-regression-pass on|off`. */
function generationFlags(args: Args): { generation?: Partial<GenerationSettings> } {
  const out: Partial<GenerationSettings> = {};
  const passes = args.flags.get("passes");
  if (passes !== undefined) {
    const list = passes.split(",").map((p) => p.trim()).filter(Boolean);
    if (list.length === 1 && list[0] === "auto") out.concernPasses = "auto";
    else {
      const bad = list.filter((p) => !(CONCERN_PASSES as readonly string[]).includes(p));
      if (bad.length || list.length === 0) throw new Error(`--passes must be auto or a list of ${CONCERN_PASSES.join(", ")}`);
      out.concernPasses = list as ConcernPass[];
    }
  }
  const maxPasses = intFlag(args, "max-passes");
  if (maxPasses !== undefined) out.maxAutoPasses = maxPasses;
  const budget = intFlag(args, "pass-budget");
  if (budget !== undefined) out.passBudget = budget;
  const rounds = intFlag(args, "lookup-rounds");
  if (rounds !== undefined) out.lookupRounds = rounds;
  const samples = intFlag(args, "samples");
  if (samples !== undefined) out.samples = samples;
  for (const [flag, key] of [["intent-pass", "intentPass"], ["fix-regression-pass", "fixRegressionPass"]] as const) {
    const raw = args.flags.get(flag);
    if (raw === undefined) continue;
    if (raw !== "on" && raw !== "off") throw new Error(`--${flag} must be on or off`);
    out[key] = raw === "on";
  }
  return Object.keys(out).length ? { generation: out } : {};
}

function judgeFlag(args: Args): "llm" | "proximity" | undefined {
  const raw = args.flags.get("judge");
  if (raw === undefined) return undefined;
  if (raw !== "llm" && raw !== "proximity") throw new Error("--judge must be llm or proximity");
  return raw;
}

function runDir(arg: string | undefined): string {
  if (!arg) throw new Error("missing run directory");
  const direct = resolve(arg);
  if (existsSync(direct)) return direct;
  const named = join(RESULTS_DIR, arg);
  if (existsSync(named)) return named;
  throw new Error(`no run at ${arg}`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const command = args.positional.shift();
  switch (command) {
    case "build": {
      const out = args.flags.get("out") ? resolve(args.flags.get("out")!) : FIXTURES_DIR;
      const only = listFlag(args, "only");
      const labelFiles = loadLabelFiles(args.flags.get("labels") ? resolve(args.flags.get("labels")!) : LABELS_DIR);
      const maxDiffBytes = intFlag(args, "max-diff-bytes");
      let built = 0;
      const skipped: string[] = [];
      for (const { file } of labelFiles) {
        for (const outcome of buildLabelFile(file, { ...(only ? { only } : {}), ...(maxDiffBytes ? { maxDiffBytes } : {}), log: (l) => console.log(l) })) {
          if (outcome.fixture) {
            writeFixture(out, outcome.fixture);
            built++;
          } else {
            skipped.push(`${outcome.id}: ${outcome.skipped}`);
            const stale = join(out, fixtureFileName(outcome.id));
            if (existsSync(stale)) rmSync(stale);
          }
        }
      }
      console.log(`\nbuilt ${built} fixtures into ${out}`);
      if (skipped.length) console.log(`skipped ${skipped.length}:\n  ${skipped.join("\n  ")}`);
      console.log("\n" + renderStats(datasetStats(loadFixtures(out))));
      return;
    }
    case "stats": {
      const dir = args.flags.get("fixtures") ? resolve(args.flags.get("fixtures")!) : FIXTURES_DIR;
      console.log(renderStats(datasetStats(loadFixtures(dir))));
      return;
    }
    case "run": {
      const cacheOnly = args.flags.has("cache-only");
      const stub = args.flags.has("stub");
      const fixtures = loadFixtures(args.flags.get("fixtures") ? resolve(args.flags.get("fixtures")!) : FIXTURES_DIR);
      const env = endpointFromEnv(process.env, { allowMissingKey: cacheOnly || stub });
      const endpoint = {
        ...env,
        ...(args.flags.get("review-reasoning") ? { reviewReasoning: parseReasoning("review-reasoning", args.flags.get("review-reasoning")!) } : {}),
        ...(args.flags.get("verify-reasoning") ? { verifyReasoning: parseReasoning("verify-reasoning", args.flags.get("verify-reasoning")!) } : {}),
        ...(args.flags.get("model") ? { model: args.flags.get("model")! } : {}),
      };
      console.log(`endpoint: ${describeEndpoint(endpoint)}`);
      const only = listFlag(args, "only");
      const judge = judgeFlag(args);
      const limit = intFlag(args, "limit");
      const repeat = intFlag(args, "repeat");
      const concurrency = intFlag(args, "concurrency");
      const tolerance = intFlag(args, "tolerance");
      const dir = await runEval({
        endpoint,
        fixtures,
        ...(only ? { only } : {}),
        ...(limit !== undefined ? { limit: positive(limit, "--limit") } : {}),
        ...(repeat !== undefined ? { repeat: Math.max(1, repeat) } : {}),
        ...(concurrency !== undefined ? { concurrency: Math.max(1, concurrency) } : {}),
        ...(tolerance !== undefined ? { tolerance } : {}),
        ...(judge ? { judge } : {}),
        ...(args.flags.has("no-cache") ? { cache: false } : {}),
        ...(cacheOnly ? { cacheOnly: true } : {}),
        ...(args.flags.has("real-clock") ? { realClock: true } : {}),
        ...(args.flags.has("drafts-only") ? { draftsOnly: true } : {}),
        ...generationFlags(args),
        ...(intFlag(args, "max-verified-drafts") !== undefined ? { maxVerifiedDrafts: positive(intFlag(args, "max-verified-drafts")!, "--max-verified-drafts") } : {}),
        ...(intFlag(args, "part-tokens") !== undefined ? { partTokens: positive(intFlag(args, "part-tokens")!, "--part-tokens") } : {}),
        ...(intFlag(args, "max-calls") !== undefined ? { maxCallsPerFixture: intFlag(args, "max-calls")! } : {}),
        ...(usdFlag(args, "max-usd") !== undefined ? { maxUsdPerFixture: usdFlag(args, "max-usd")! } : {}),
        ...(args.flags.get("label") ? { label: args.flags.get("label")! } : {}),
        ...(args.flags.has("stub") ? { stub: oracleStub(fixtures) } : {}),
        log: (l) => console.log(l),
      });
      console.log(`\nreport: ${join(dir, "report.md")}`);
      return;
    }
    case "score": {
      const dir = runDir(args.positional[0]);
      const judge = judgeFlag(args);
      const tolerance = intFlag(args, "tolerance");
      const endpoint = judge === "proximity" ? null : endpointFromEnv(process.env, { allowMissingKey: true });
      await scoreRunDir(dir, {
        endpoint,
        ...(judge ? { judge } : {}),
        ...(tolerance !== undefined ? { tolerance } : {}),
        ...(args.flags.has("cache-only") ? { cacheOnly: true } : {}),
        log: (l) => console.log(l),
      });
      console.log(`report: ${join(dir, "report.md")}`);
      return;
    }
    case "compare": {
      console.log(compareRuns(runDir(args.positional[0]), runDir(args.positional[1])));
      return;
    }
    case "list": {
      if (existsSync(RESULTS_DIR)) for (const d of readdirSync(RESULTS_DIR).sort()) console.log(d);
      return;
    }
    default:
      console.log("usage: bun run eval <build|stats|run|score|compare|list> [options]   (see docs/EVAL.md)");
      if (command !== undefined && command !== "help") process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(scrub(error instanceof Error ? error.message : String(error), null));
  process.exitCode = 1;
});
