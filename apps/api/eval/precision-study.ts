/** Reproduce docs/precision/README.md offline. Only the simulated outcomes enter the live dashboard code. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildPulse, countFindings, type PulseFinding } from "../src/overview/pulse.ts";
import { loadFixtures } from "./lib/io.ts";

// Fixed-format numeric snapshot. The final field contains one code per finding, inline first.
const csv = readFileSync(resolve(import.meta.dirname, "../../../docs/precision/reviews.csv"), "utf8");
const [header, ...lines] = csv.trim().split(/\r?\n/);
assert.equal(header, "pr,utc,quota,drafts,gate,refuted,held,merged,posted,inline,audit");
const rows = lines.map((line) => {
  const cells = line.split(",");
  assert.equal(cells.length, 11);
  const [pr, utc, quota, drafts, gate, refuted, held, merged, posted, inline, audit] = cells as
    [string, string, string, string, string, string, string, string, string, string, string];
  assert([pr, quota, drafts, gate, refuted, held, merged, posted, inline].every(x => /^\d+$/.test(x)), line);
  assert(Number.isFinite(Date.parse(utc)) && /^[01]$/.test(quota), line);
  assert.equal(+drafts, +gate + +refuted + +held + +merged + +posted, line);
  assert(/^[CDRU]*$/.test(audit) && audit.length === +posted && +inline <= +posted, line);
  return { pr, utc, quota: +quota, drafts: +drafts, gate: +gate, refuted: +refuted, held: +held,
    merged: +merged, posted: +posted, inline: +inline, audit };
});
assert.equal(new Set(rows.map(r => r.pr + "/" + r.utc)).size, rows.length);
const prs = new Set(rows.map(r => r.pr));
const sum = (key: "quota" | "drafts" | "gate" | "refuted" | "held" | "merged" | "posted" | "inline") =>
  rows.reduce((n, r) => n + r[key], 0);
const tally = (codes: string) => Object.fromEntries([..."CDRU"].map(c => [c, codes.split(c).length - 1]));
console.log("GitHub", {
  prs: prs.size, rounds: rows.length, quota: sum("quota"),
  quotaOnlyPRs: [...prs].filter(pr => rows.every(r => r.pr !== pr || r.quota)).length,
  prsWithFindings: new Set(rows.filter(r => r.posted).map(r => r.pr)).size,
  drafts: sum("drafts"), gate: sum("gate"), refutedOrDropped: sum("refuted"), held: sum("held"),
  merged: sum("merged"), posted: sum("posted"), inline: sum("inline"),
  inlineAudit: tally(rows.map(r => r.audit.slice(0, r.inline)).join("")),
  summaryAudit: tally(rows.map(r => r.audit.slice(r.inline)).join("")),
});

// Hypothetical states, not a reconstruction of tenant data. Exercise both raw and cached paths.
const now = Date.UTC(2026, 11, 29, 18);
function simulate(internal: number, accepted: number, rejected: number) {
  const rowsOf = (n: number, f: Omit<PulseFinding, "createdAt">): PulseFinding[] =>
    Array.from({ length: n }, () => ({ ...f, createdAt: now }));
  const findings = [
    ...rowsOf(internal, { status: "dismissed" }),
    ...rowsOf(accepted, { status: "resolved", feedback: "helpful" }),
    ...rowsOf(rejected, { status: "dismissed", publication: "inline", feedback: "dismiss" }),
    ...rowsOf(sum("posted") - accepted - rejected, { status: "posted" }),
  ];
  const pulseCounts = countFindings(findings);
  const input = { now, days: 14, spend: [] };
  const raw = buildPulse({ ...input, findings, reviews: [] }).current;
  const cached = buildPulse({ ...input, findings: [], reviews: [{ startedAt: now, status: "completed", pulseCounts }] }).current;
  assert.equal(cached.precision, raw.precision);
  const legacy = accepted + rejected + internal ? accepted / (accepted + rejected + internal) : null;
  assert.equal(cached.precision, accepted + rejected ? accepted / (accepted + rejected) : null);
  console.log("Simulation", { internal, accepted, rejected, legacy, pulseCounts, helpfulRate: cached.precision });
}
const excluded = sum("drafts") - sum("posted");
for (const internal of [excluded, 0]) {
  simulate(internal, 0, 0);
  simulate(internal, 5, 1);
  simulate(internal, 8, 1);
}

// One attribution per (bot, label), including issues shared by multiple bots.
const fixtures = loadFixtures();
const labels = fixtures.flatMap(f => f.labels);
const bots = [...new Set(labels.flatMap(l => l.sources.map(s => s.bot)))].sort();
for (const bot of bots) {
  const matches = labels.filter(l => l.sources.some(s => s.bot === bot));
  const mustFind = matches.filter(l => l.kind === "mustFind").length;
  const attributed = fixtures.filter(f => f.labels.some(l => l.sources.some(s => s.bot === bot)));
  console.log(bot, { prs: attributed.length, mustFind, mustNotPost: matches.length - mustFind });
}
