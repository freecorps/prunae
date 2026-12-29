/** Markdown for `report.md`, `eval stats` and `eval compare`. */
import { join } from "node:path";
import { pairedReport } from "./paired.ts";
import { readJson } from "./io.ts";
import type { RunMeta, RunScore } from "./run.ts";
import type { DraftSummary, FixtureOutput, Rate, RepeatSummary } from "./score.ts";
import type { EvalFixture } from "./types.ts";

const pct = (r: Rate) => (r.total ? `${(r.rate * 100).toFixed(1)}% (${r.hit}/${r.total})` : "–");
const usd = (n: number) => `$${n.toFixed(n < 1 ? 4 : 2)}`;
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const num = (n: number, d = 2) => n.toFixed(d);

function table(head: string[], rows: (string | number)[][]): string {
  return [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

function rateTable(title: string, rates: Record<string, Rate>): string {
  const keys = Object.keys(rates).sort();
  return keys.length ? `${title}\n\n${table(["", "rate"], keys.map((k) => [k, pct(rates[k]!)]))}` : "";
}

// ---------------------------------------------------------------------------------------------------------------
// Dataset stats
// ---------------------------------------------------------------------------------------------------------------

export interface DatasetStats {
  fixtures: number;
  byRepo: Record<string, { fixtures: number; mustFind: number; mustNotPost: number; offDiff: number; diffKiB: number; files: number }>;
  mustFind: number;
  mustNotPost: number;
  byCategory: Record<string, number>;
  byReason: Record<string, number>;
}

export function datasetStats(fixtures: readonly EvalFixture[]): DatasetStats {
  const stats: DatasetStats = { fixtures: fixtures.length, byRepo: {}, mustFind: 0, mustNotPost: 0, byCategory: {}, byReason: {} };
  for (const f of fixtures) {
    const repo = (stats.byRepo[f.repo] ??= { fixtures: 0, mustFind: 0, mustNotPost: 0, offDiff: 0, diffKiB: 0, files: 0 });
    repo.fixtures++;
    repo.diffKiB += Buffer.byteLength(f.bundle.diff) / 1024;
    repo.files += f.bundle.files.length;
    for (const l of f.labels) {
      if (!l.inDiff) repo.offDiff++;
      if (l.kind === "mustFind") {
        repo.mustFind++;
        stats.mustFind++;
        stats.byCategory[l.category] = (stats.byCategory[l.category] ?? 0) + 1;
      } else {
        repo.mustNotPost++;
        stats.mustNotPost++;
        stats.byReason[l.reason ?? "unknown"] = (stats.byReason[l.reason ?? "unknown"] ?? 0) + 1;
      }
    }
  }
  return stats;
}

export function renderStats(s: DatasetStats): string {
  const repos = Object.keys(s.byRepo).sort();
  return [
    `${s.fixtures} fixtures · ${s.mustFind} mustFind · ${s.mustNotPost} mustNotPost`,
    "",
    table(
      ["repo", "fixtures", "mustFind", "mustNotPost", "off-diff labels", "diff KiB", "snapshot files"],
      repos.map((r) => {
        const x = s.byRepo[r]!;
        return [r, x.fixtures, x.mustFind, x.mustNotPost, x.offDiff, Math.round(x.diffKiB), x.files];
      }),
    ),
    "",
    `mustFind by category: ${Object.entries(s.byCategory).sort().map(([k, v]) => `${k} ${v}`).join(", ")}`,
    `mustNotPost by reason: ${Object.entries(s.byReason).sort().map(([k, v]) => `${k} ${v}`).join(", ")}`,
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// Run report
// ---------------------------------------------------------------------------------------------------------------

function repeatSection(r: RepeatSummary): string {
  const c = r.cost;
  const d = r.drafts;
  const g = r.gatedDrafts;
  const byPass = (x: DraftSummary) =>
    Object.entries(x.byPass ?? {})
      .sort()
      .map(([k, v]) => `${k} ${v.drafts}→${v.mustFind}`)
      .join(", ") || "–";
  const draftRows: (string | number)[][] = [
    ...(d
      ? [
          ["DRAFT recall: mustFind with a pre-critique draft (generation alone)", pct(d.recall)],
          ["DRAFT recall (labels inside the diff)", pct(d.recallInDiff)],
          ["drafts", `${d.count} (${num(d.perPr)}/PR, ${d.extras} match no label)`],
          ["mustNotPost drafted (the verifier must drop these)", pct(d.mustNotPost)],
          ["drafts by pass (drafts → mustFind matched)", byPass(d)],
        ]
      : []),
    ...(g
      ? [
          ["GATED draft recall: drafts that passed the evidence gates", pct(g.recall)],
          ["gated drafts", `${g.count} (${num(g.perPr)}/PR, ${g.extras} match no label)`],
          ["mustNotPost after the gates", pct(g.mustNotPost)],
          ["gated drafts by pass", byPass(g)],
        ]
      : []),
  ];
  return [
    table(
      ["metric", "value"],
      [
        ...draftRows,
        ["mustFind recall (all labels; failed fixtures count as misses)", pct(r.recall)],
        ["mustFind recall (labels inside the diff)", pct(r.recallInDiff)],
        ["mustFind recall (completed fixtures only)", pct(r.recallCompleted)],
        ["mustNotPost posted anyway (lower is better)", pct(r.mustNotPost)],
        ["unlabelled extra findings (precision proxy, not necessarily wrong)", `${r.extras} (${num(r.extrasPerPr)}/PR)`],
        ["comments posted", `${r.comments} (${num(r.commentsPerPr)}/PR)`],
        ["fixtures failed", `${r.failed}/${r.fixtures}`],
        ["cost", `${usd(c.usd)} (${usd(r.usdPerPr)}/PR) · ${num(c.planCredits, 4)} plan credits`],
        ["tokens", `in ${c.inputTokens} (cached ${c.cachedInputTokens}) · out ${c.outputTokens} (reasoning ${c.reasoningTokens})`],
        ["LLM calls", `${c.calls} (${c.cachedCalls} from cache, ${r.stages.callErrors} errored, ${r.stages.truncatedCalls} hit the output cap)`],
        ["tool calls with invalid JSON arguments", r.stages.invalidToolArgs],
        ["model time per PR", `p50 ${secs(r.latency.p50Ms)} · p90 ${secs(r.latency.p90Ms)} · max ${secs(r.latency.maxMs)}`],
        ["part paths", Object.entries(r.stages.parts).sort().map(([k, v]) => `${k} ${v}`).join(", ") || "–"],
        ["calls by stage", Object.entries(r.stages.callsByStage).sort().map(([k, v]) => `${k} ${v}`).join(", ") || "–"],
        ["failures by stage", Object.entries(r.stages.failures).sort().map(([k, v]) => `${k} ${v}`).join(", ") || "–"],
      ],
    ),
    "",
    rateTable("Recall by repository", r.recallByRepo),
    "",
    rateTable("Recall by category", r.recallByCategory),
    "",
    d ? rateTable("Draft recall by repository", d.recallByRepo) : "",
    "",
    d ? rateTable("Draft recall by category", d.recallByCategory) : "",
    "",
    rateTable("mustNotPost posted, by repository", r.mustNotPostByRepo),
    "",
    rateTable("mustNotPost posted, by rejection reason", r.mustNotPostByReason),
  ].join("\n");
}

export function renderReport(meta: RunMeta, score: RunScore, fixtures: readonly Pick<EvalFixture, "id" | "labels">[], outputs: readonly FixtureOutput[]): string {
  const labels = new Map(fixtures.map((f) => [f.id, new Map(f.labels.map((l) => [l.id, l]))]));
  const findings = new Map(outputs.map((o) => [`${o.fixtureId}.r${o.repeat}`, new Map(o.findings.map((f) => [f.id, f]))]));
  const drafts = new Map(outputs.map((o) => [`${o.fixtureId}.r${o.repeat}`, new Map((o.drafts ?? []).map((f) => [f.id, f]))]));
  const out: string[] = [
    `# Prunae freecorps eval — ${meta.runId}`,
    "",
    `- endpoint: ${meta.endpoint}`,
    `- commit: ${meta.gitSha ?? "unknown"} · clock: ${meta.clock} · repeats: ${meta.repeat} · fixtures: ${meta.fixtures.length}${meta.draftsOnly ? " · **drafts only** (no critique: only draft metrics are meaningful)" : ""}`,
    ...(meta.generation ? [`- generation overrides: ${JSON.stringify(meta.generation)}`] : []),
    `- scoring: ±${score.tolerance} lines, judge=${score.judge} (${score.judgeCost.calls} calls, ${score.judgeCost.cachedCalls} cached, ${usd(score.judgeCost.usd)}, ${score.judgeCost.unclear} unclear${score.judgeCost.errors ? `, **${score.judgeCost.errors} failed — those pairs count as misses**` : ""})`,
    "",
    "Recall is relative to what any peer bot raised and the maintainer then fixed; extras are findings no label covers.",
    "",
  ];
  if (meta.repeat > 1) {
    const v = score.variance;
    out.push(
      "## Variance across repeats",
      "",
      table(
        ["metric", "mean", "stdev", "min", "max"],
        (Object.keys(v) as (keyof typeof v)[]).map((k) => [k, num(v[k].mean, 4), num(v[k].stdev, 4), num(v[k].min, 4), num(v[k].max, 4)]),
      ),
      "",
    );
  }
  for (const r of score.repeats) out.push(`## Repeat ${r.repeat}`, "", repeatSection(r), "");

  out.push("## Per fixture (repeat 0)", "");
  out.push(
    table(
      ["fixture", "status", "drafts", "mustFind drafted", "posted", "mustFind hit", "mustNotPost posted", "extras"],
      score.fixtures
        .filter((s) => s.repeat === 0)
        .map((s) => {
          const f = s.labels.filter((l) => l.kind === "mustFind");
          const n = s.labels.filter((l) => l.kind === "mustNotPost");
          const drafted = s.drafts ? `${s.drafts.labels.filter((l) => l.kind === "mustFind" && l.hit).length}/${f.length}` : "–";
          return [s.fixtureId, s.status === "ok" ? "ok" : `failed: ${(s.error ?? "").slice(0, 60)}`, s.drafts?.count ?? "–", drafted, s.comments, `${f.filter((l) => l.hit).length}/${f.length}`, `${n.filter((l) => l.hit).length}/${n.length}`, s.extras.length];
        }),
    ),
    "",
  );

  out.push("## Label outcomes (repeat 0)", "");
  for (const s of score.fixtures.filter((x) => x.repeat === 0)) {
    const ls = labels.get(s.fixtureId);
    const fs = findings.get(`${s.fixtureId}.r0`);
    const ds = drafts.get(`${s.fixtureId}.r0`);
    const draftOutcomes = new Map((s.drafts?.labels ?? []).map((o) => [o.labelId, o]));
    out.push(`### ${s.fixtureId}`, "");
    for (const o of s.labels) {
      const l = ls?.get(o.labelId);
      if (!l) continue;
      const mark = l.kind === "mustFind" ? (o.hit ? "FOUND" : "missed") : o.hit ? "POSTED (rejected by maintainer)" : "not posted";
      const by = o.hit && o.findingId ? ` ← "${fs?.get(o.findingId)?.title ?? o.findingId}" (Δ${o.distance})` : "";
      const d = draftOutcomes.get(o.labelId);
      const drafted = d?.hit && d.findingId ? ` · drafted as "${ds?.get(d.findingId)?.title ?? d.findingId}" (Δ${d.distance})` : s.drafts ? " · not drafted" : "";
      out.push(`- [${l.id}] ${mark} — ${l.path}:${l.line} ${l.description}${by}${drafted}`);
    }
    for (const id of s.extras) {
      const f = fs?.get(id);
      if (f) out.push(`- [extra] ${f.path}:${f.line} ${f.severity} — ${f.title}`);
    }
    out.push("");
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// Compare
// ---------------------------------------------------------------------------------------------------------------

function delta(a: number, b: number, digits = 3, pctPoints = false): string {
  const d = b - a;
  const sign = d > 0 ? "+" : "";
  return pctPoints ? `${sign}${(d * 100).toFixed(1)} pp` : `${sign}${d.toFixed(digits)}`;
}

/** Repeat-0 headline metrics of two runs, plus labels that flipped. */
export function compareRuns(dirA: string, dirB: string): string {
  const a = readJson<RunScore>(join(dirA, "score.json"));
  const b = readJson<RunScore>(join(dirB, "score.json"));
  const ma = readJson<RunMeta>(join(dirA, "run.json"));
  const mb = readJson<RunMeta>(join(dirB, "run.json"));
  const ra = a.repeats[0];
  const rb = b.repeats[0];
  if (!ra || !rb) return "one of the runs has no scored repeat";
  const common = ma.fixtures.filter((f) => mb.fixtures.includes(f));
  const noRate: Rate = { hit: 0, total: 0, rate: 0 };
  const rows: (string | number)[][] = [
    ["DRAFT recall", pct(ra.drafts?.recall ?? noRate), pct(rb.drafts?.recall ?? noRate), delta(ra.drafts?.recall.rate ?? 0, rb.drafts?.recall.rate ?? 0, 3, true)],
    ["drafts / PR", num(ra.drafts?.perPr ?? 0), num(rb.drafts?.perPr ?? 0), delta(ra.drafts?.perPr ?? 0, rb.drafts?.perPr ?? 0, 2)],
    ["GATED draft recall", pct(ra.gatedDrafts?.recall ?? noRate), pct(rb.gatedDrafts?.recall ?? noRate), delta(ra.gatedDrafts?.recall.rate ?? 0, rb.gatedDrafts?.recall.rate ?? 0, 3, true)],
    ["gated drafts / PR", num(ra.gatedDrafts?.perPr ?? 0), num(rb.gatedDrafts?.perPr ?? 0), delta(ra.gatedDrafts?.perPr ?? 0, rb.gatedDrafts?.perPr ?? 0, 2)],
    ["mustNotPost drafted", pct(ra.drafts?.mustNotPost ?? noRate), pct(rb.drafts?.mustNotPost ?? noRate), delta(ra.drafts?.mustNotPost.rate ?? 0, rb.drafts?.mustNotPost.rate ?? 0, 3, true)],
    ["mustFind recall", pct(ra.recall), pct(rb.recall), delta(ra.recall.rate, rb.recall.rate, 3, true)],
    ["recall (completed only)", pct(ra.recallCompleted), pct(rb.recallCompleted), delta(ra.recallCompleted.rate, rb.recallCompleted.rate, 3, true)],
    ["mustNotPost posted", pct(ra.mustNotPost), pct(rb.mustNotPost), delta(ra.mustNotPost.rate, rb.mustNotPost.rate, 3, true)],
    ["extras / PR", num(ra.extrasPerPr), num(rb.extrasPerPr), delta(ra.extrasPerPr, rb.extrasPerPr, 2)],
    ["comments / PR", num(ra.commentsPerPr), num(rb.commentsPerPr), delta(ra.commentsPerPr, rb.commentsPerPr, 2)],
    ["USD / PR", usd(ra.usdPerPr), usd(rb.usdPerPr), delta(ra.usdPerPr, rb.usdPerPr, 4)],
    ["p90 model time", secs(ra.latency.p90Ms), secs(rb.latency.p90Ms), delta(ra.latency.p90Ms / 1000, rb.latency.p90Ms / 1000, 1)],
    ["p50 model time", secs(ra.latency.p50Ms), secs(rb.latency.p50Ms), delta(ra.latency.p50Ms / 1000, rb.latency.p50Ms / 1000, 1)],
    ["failed fixtures", ra.failed, rb.failed, delta(ra.failed, rb.failed, 0)],
    ["invalid tool-call JSON", ra.stages.invalidToolArgs ?? 0, rb.stages.invalidToolArgs ?? 0, delta(ra.stages.invalidToolArgs ?? 0, rb.stages.invalidToolArgs ?? 0, 0)],
  ];
  const repos = [...new Set([...Object.keys(ra.recallByRepo), ...Object.keys(rb.recallByRepo)])].sort();
  for (const repo of repos) {
    const x = ra.recallByRepo[repo] ?? { hit: 0, total: 0, rate: 0 };
    const y = rb.recallByRepo[repo] ?? { hit: 0, total: 0, rate: 0 };
    rows.push([`recall ${repo}`, pct(x), pct(y), delta(x.rate, y.rate, 3, true)]);
  }
  for (const repo of repos) {
    const x = ra.drafts?.recallByRepo[repo] ?? noRate;
    const y = rb.drafts?.recallByRepo[repo] ?? noRate;
    rows.push([`draft recall ${repo}`, pct(x), pct(y), delta(x.rate, y.rate, 3, true)]);
  }
  // Flips cover the fixtures both runs replayed; a label only one run saw has nothing to flip from.
  const flips = (kind: "mustFind" | "mustNotPost") => {
    const hitsA = new Map<string, boolean>();
    for (const s of a.fixtures.filter((x) => x.repeat === 0)) for (const l of s.labels) if (l.kind === kind) hitsA.set(`${s.fixtureId}/${l.labelId}`, l.hit);
    const gained: string[] = [];
    const lost: string[] = [];
    for (const s of b.fixtures.filter((x) => x.repeat === 0)) {
      for (const l of s.labels) {
        if (l.kind !== kind) continue;
        const before = hitsA.get(`${s.fixtureId}/${l.labelId}`);
        if (before === undefined) continue;
        if (!before && l.hit) gained.push(`${s.fixtureId}/${l.labelId}`);
        if (before && !l.hit) lost.push(`${s.fixtureId}/${l.labelId}`);
      }
    }
    return { gained, lost };
  };
  const draftFlips = () => {
    const hitsA = new Map<string, boolean>();
    for (const s of a.fixtures.filter((x) => x.repeat === 0)) for (const l of s.drafts?.labels ?? []) if (l.kind === "mustFind") hitsA.set(`${s.fixtureId}/${l.labelId}`, l.hit);
    const gained: string[] = [];
    const lost: string[] = [];
    for (const s of b.fixtures.filter((x) => x.repeat === 0)) {
      for (const l of s.drafts?.labels ?? []) {
        const before = hitsA.get(`${s.fixtureId}/${l.labelId}`);
        if (l.kind !== "mustFind" || before === undefined) continue;
        if (!before && l.hit) gained.push(`${s.fixtureId}/${l.labelId}`);
        if (before && !l.hit) lost.push(`${s.fixtureId}/${l.labelId}`);
      }
    }
    return { gained, lost };
  };
  const df = draftFlips();
  const f = flips("mustFind");
  const n = flips("mustNotPost");
  return [
    `# ${ma.runId} → ${mb.runId}`,
    "",
    `A: ${ma.endpoint} @ ${ma.gitSha?.slice(0, 10) ?? "?"} · B: ${mb.endpoint} @ ${mb.gitSha?.slice(0, 10) ?? "?"}`,
    `fixtures: A ${ma.fixtures.length}, B ${mb.fixtures.length}, shared ${common.length}${common.length !== ma.fixtures.length || common.length !== mb.fixtures.length ? " (headline metrics cover each run's own fixtures)" : ""}`,
    `scoring: A ±${a.tolerance} ${a.judge} · B ±${b.tolerance} ${b.judge}`,
    "",
    pairedReport(ma, mb, a, b),
    "",
    "## First repeat only",
    "",
    table(["metric", "A", "B", "Δ"], rows),
    "",
    `label flips (shared fixtures only):`,
    `mustFind newly found (${f.gained.length}): ${f.gained.join(", ") || "–"}`,
    `mustFind no longer found (${f.lost.length}): ${f.lost.join(", ") || "–"}`,
    `mustNotPost newly posted (${n.gained.length}): ${n.gained.join(", ") || "–"}`,
    `mustNotPost no longer posted (${n.lost.length}): ${n.lost.join(", ") || "–"}`,
    `mustFind newly drafted (${df.gained.length}): ${df.gained.join(", ") || "–"}`,
    `mustFind no longer drafted (${df.lost.length}): ${df.lost.join(", ") || "–"}`,
  ].join("\n");
}
