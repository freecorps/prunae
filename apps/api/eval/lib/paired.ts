import type { RunMeta, RunScore } from "./run.ts";
import type { FixtureScore } from "./score.ts";

type Counts = { found: number; possible: number; wrong: number; extra: number; failed: number; unclear: number };
const empty = (): Counts => ({ found: 0, possible: 0, wrong: 0, extra: 0, failed: 0, unclear: 0 });

function aggregate(rows: FixtureScore[]) {
  const byPr = new Map<string, Counts>();
  for (const row of rows) {
    const c = byPr.get(row.fixtureId) ?? empty();
    byPr.set(row.fixtureId, c);
    c.failed += Number(row.status === "failed");
    c.unclear += row.judgeUnclear;
    c.extra += row.extras.length;
    for (const label of row.labels) {
      if (label.kind === "mustFind") c.possible++;
      if (!label.hit || row.status !== "ok") continue;
      if (label.kind === "mustFind") c.found++;
      else c.wrong++;
    }
  }
  return byPr;
}

function sum(sample: string[], data: Map<string, Counts>) {
  const totals = empty();
  for (const key of sample) {
    const c = data.get(key)!;
    totals.found += c.found;
    totals.possible += c.possible;
    totals.wrong += c.wrong;
    totals.extra += c.extra;
    totals.failed += c.failed;
    totals.unclear += c.unclear;
  }
  return totals;
}

const precision = (c: Counts) => c.found / (c.found + c.wrong);
const recall = (c: Counts) => c.found / c.possible;
const pct = (value: number) => Number.isFinite(value) ? (value * 100).toFixed(1) + "%" : "n/a";

/** Reject unpaired runs, including interrupted ones. A recorded failure remains a recall miss. */
export function pairedReport(ma: RunMeta, mb: RunMeta, a: RunScore, b: RunScore): string {
  const skip = "Paired estimate unavailable. ";
  if (ma.draftsOnly || mb.draftsOnly) return skip + "Draft-only run.";
  if (!a.scorer || a.scorer !== b.scorer || a.tolerance !== b.tolerance || a.judge !== b.judge)
    return skip + "Unknown or different scoring settings.";
  const keys = [...ma.fixtures].sort();
  const count = keys.length * ma.repeat;
  if (!count || ma.repeat !== mb.repeat || keys.length !== mb.fixtures.length ||
      keys.some(k => !ma.fixtureHashes?.[k] || ma.fixtureHashes[k] !== mb.fixtureHashes?.[k]))
    return skip + "Require identical snapshots, labels and repeat counts.";
  for (const s of [a, b]) {
    const seen = new Set(s.fixtures.map(f => f.fixtureId + "/" + f.repeat));
    if (s.fixtures.length !== count || seen.size !== count || keys.some(k =>
      Array.from({ length: ma.repeat }, (_, i) => k + "/" + i).some(id => !seen.has(id))))
      return skip + "Missing or duplicate replay.";
  }
  const left = aggregate(a.fixtures), right = aggregate(b.fixtures);
  const x = sum(keys, left), y = sum(keys, right);
  // Draw the same PRs on both sides, keeping all of a PR's repeated calls together.
  const samples = 2000;
  let seed = 71431;
  const draws: number[][] = [[], []];
  const metrics = [precision, recall];
  if (keys.length >= 10) {
    for (let i = 0; i < samples; i++) {
      const sample = keys.map(() => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return keys[Math.floor(seed / 2 ** 32 * keys.length)]!;
      });
      const l = sum(sample, left), r = sum(sample, right);
      metrics.forEach((metric, j) => draws[j]!.push(metric(r) - metric(l)));
    }
  }
  const line = (name: string, i: number) => {
    const metric = metrics[i]!;
    const ds = draws[i]!.filter(Number.isFinite).sort((u, v) => u - v);
    const pp = (n: number) => (100 * n).toFixed(1);
    const interval = ds.length < 0.975 * samples ? "insufficient support" :
      "[" + pp(ds[Math.floor(ds.length * 0.025)]!) + ", " + pp(ds[Math.floor(ds.length * 0.975)]!) + "] pp";
    const delta = metric(y) - metric(x);
    return name + " A " + pct(metric(x)) + ", B " + pct(metric(y)) +
      (Number.isFinite(delta) ? ", change " + pp(delta) + " pp, paired 95% CI " + interval : ", change n/a");
  };
  const details = (c: Counts) => (c.found + c.wrong) + " matched, " + c.extra + " unlabelled, " +
    c.wrong + " known negatives posted, " + c.failed + " failed, " + c.unclear + " unclear judgements across stages";
  return [
    "## Paired analysis (" + keys.length + " PRs x " + ma.repeat + " repeats)",
    ...(ma.endpoint === "stub" || mb.endpoint === "stub" ? ["Synthetic run. Do not infer model quality."] : []),
    ...(a.judge === "proximity" ? ["Proximity only. Matches are unverified."] : []),
    "A " + details(x), "B " + details(y),
    line("Precision on matched labels only", 0), line("Operational recall", 1),
    "Unlabelled findings need independent review. Historical labels cannot estimate overall precision.",
  ].join("\n\n");
}
