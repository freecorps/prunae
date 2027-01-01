/**
 * Weekly engineering digest: a pure renderer (Markdown + self-contained HTML) over plain numbers the org shard
 * aggregates (`ember/digests.ts`). No I/O, deterministic for a given input, every user-controlled string escaped.
 */

export type DigestSeverity = "critical" | "high" | "medium" | "low" | "info";

export interface DigestFinding {
  repository: string;
  prNumber: number;
  path: string;
  line: number;
  severity: DigestSeverity;
  title: string;
}

export interface DigestData {
  orgName: string;
  periodStart: number;
  periodEnd: number;
  /** The period had more activity than one digest reads: everything but `spend` covers the most recent part of it. */
  truncated?: true;
  reviews: {
    total: number;
    completed: number;
    failed: number;
    pullRequests: number;
    repositories: number;
    verdicts: { approve: number; comment: number; request_changes: number; partial: number };
    filesReviewed: number;
    medianDurationMs: number | null;
  };
  findings: {
    posted: number;
    bySeverity: Record<DigestSeverity, number>;
    helpful: number;
    dismissed: number;
    top: DigestFinding[];
  };
  secrets: { caught: number; repositories: string[] };
  spend: {
    calls: number;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    estimatedUsd: number;
    /** OpenDesign Cloud plan credits (existing endpoints with the `opendesign` provider). */
    openDesignCredits: number;
    openDesignUsd: number;
    topStages: { stage: string; estimatedUsd: number; calls: number }[];
    /** How many of the latest calls `topStages` adds up, when that is not all of them. */
    topStagesCalls?: number;
    /** Older calls are missing: the usage rollup is still being built. */
    partial?: true;
  };
  peerRecall: { evaluations: number; issues: number; recalled: number; prunaeOnly: number };
  checks: { runs: number; pass: number; warn: number; block: number; advisories: number };
  autofix: { requested: number; completed: number; rejected: number };
  visual: { checks: number; issues: number };
}

const DAY_MS = 24 * 60 * 60 * 1000;

function date(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function pct(part: number, total: number): string {
  return total > 0 ? `${Math.round((part / total) * 100)}%` : "—";
}

function usd(value: number): string {
  return value >= 100 ? `$${value.toFixed(0)}` : value >= 1 ? `$${value.toFixed(2)}` : `$${value.toFixed(4)}`;
}

function compact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

function duration(ms: number | null): string {
  if (ms === null) return "—";
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

/** Markdown inline text: no HTML, no link / image / emphasis injection. */
function mdText(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+!|<>]/g, (c) => `\\${c}`).replace(/\s+/g, " ").trim();
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const SEVERITY_ORDER: readonly DigestSeverity[] = ["critical", "high", "medium", "low", "info"];

const TRUNCATED_NOTE = "This period had more activity than one digest reads. Everything but the spend covers its most recent part.";

export function digestTitle(data: DigestData): string {
  return `Prunae weekly digest — ${data.orgName} (${date(data.periodStart)} → ${date(data.periodEnd)})`;
}

interface Section {
  title: string;
  rows: [string, string][];
}

function sections(data: DigestData): Section[] {
  const r = data.reviews;
  const recall = pct(data.peerRecall.recalled, data.peerRecall.issues);
  return [
    {
      title: "Reviews",
      rows: [
        ["Reviews run", `${r.total} (${r.completed} completed, ${r.failed} failed)`],
        ["Pull requests", `${r.pullRequests} across ${r.repositories} repositories`],
        ["Verdicts", `✅ ${r.verdicts.approve} approve · 💬 ${r.verdicts.comment} comment · ⛔ ${r.verdicts.request_changes} changes requested · ◐ ${r.verdicts.partial} partial`],
        ["Files reviewed", compact(r.filesReviewed)],
        ["Median review time", duration(r.medianDurationMs)],
      ],
    },
    {
      title: "Findings",
      rows: [
        ["Posted", String(data.findings.posted)],
        ["By severity", SEVERITY_ORDER.map((s) => `${s} ${data.findings.bySeverity[s]}`).join(" · ")],
        ["Developer feedback", `${data.findings.helpful} helpful · ${data.findings.dismissed} dismissed`],
        ["Secret leaks caught", `${data.secrets.caught}${data.secrets.repositories.length > 0 ? ` (${data.secrets.repositories.join(", ")})` : ""}`],
      ],
    },
    {
      title: "Merge Gate & automation",
      rows: [
        ["Pre-merge check runs", `${data.checks.runs} (pass ${data.checks.pass} · warn ${data.checks.warn} · block ${data.checks.block})`],
        ["Dependency advisories", String(data.checks.advisories)],
        ["Autofixes", `${data.autofix.completed} applied of ${data.autofix.requested} requested (${data.autofix.rejected} refused by guards)`],
        ["Visual checks", `${data.visual.checks} preview(s), ${data.visual.issues} runtime issue(s)`],
      ],
    },
    {
      title: "Spend",
      rows: [
        ["LLM calls", `${data.spend.calls} · ${compact(data.spend.inputTokens)} in / ${compact(data.spend.outputTokens)} out (${compact(data.spend.reasoningTokens)} reasoning)`],
        ["Estimated cost", `${usd(data.spend.estimatedUsd)}${data.spend.partial ? " (still totalling: older calls are missing)" : ""}`],
        ["OpenDesign Cloud", `${data.spend.openDesignCredits.toFixed(2)} plan credits (${usd(data.spend.openDesignUsd)})`],
        [data.spend.topStagesCalls !== undefined ? `Top stages (latest ${data.spend.topStagesCalls} calls)` : "Top stages", data.spend.topStages.length > 0 ? data.spend.topStages.map((s) => `${s.stage} ${usd(s.estimatedUsd)}`).join(" · ") : "—"],
      ],
    },
    {
      title: "Quality",
      rows: [
        ["Peer recall", data.peerRecall.issues > 0 ? `${recall} (${data.peerRecall.recalled}/${data.peerRecall.issues} peer issues, ${data.peerRecall.evaluations} merged PRs)` : "no merged PRs evaluated"],
        ["Prunae-only findings", String(data.peerRecall.prunaeOnly)],
      ],
    },
  ];
}

/** The digest as GitHub-flavoured Markdown. */
export function renderDigestMarkdown(data: DigestData): string {
  const lines = [`# ${mdText(digestTitle(data))}`, ""];
  if (data.truncated) lines.push(`_${TRUNCATED_NOTE}_`, "");
  for (const section of sections(data)) {
    lines.push(`## ${section.title}`, "", "| | |", "|---|---|");
    for (const [label, value] of section.rows) lines.push(`| ${label} | ${mdText(value).replace(/\\\(/g, "(").replace(/\\\)/g, ")")} |`);
    lines.push("");
  }
  lines.push("## Top findings", "");
  if (data.findings.top.length === 0) lines.push("No high-severity findings this week. 🎉");
  for (const f of data.findings.top) {
    lines.push(`- **${f.severity}** ${mdText(f.repository)}#${f.prNumber} \`${f.path.replace(/`/g, "'")}:${f.line}\` — ${mdText(f.title)}`);
  }
  lines.push("", `<sub>Generated by Prunae for ${date(data.periodStart)} → ${date(data.periodEnd)} (${Math.round((data.periodEnd - data.periodStart) / DAY_MS)} days).</sub>`, "");
  return lines.join("\n");
}

/** The digest as plain text, for mail clients that show no HTML. */
export function renderDigestText(data: DigestData, footer: string): string {
  const line = (text: string) => text.replace(/\s+/g, " ").trim();
  const lines = [line(digestTitle(data)), ""];
  if (data.truncated) lines.push(TRUNCATED_NOTE, "");
  for (const section of sections(data)) lines.push(section.title, ...section.rows.map(([label, value]) => `- ${label}: ${line(value)}`), "");
  lines.push("Top findings");
  if (data.findings.top.length === 0) lines.push("No high-severity findings this week.");
  for (const f of data.findings.top) lines.push(`- ${f.severity}: ${line(`${f.repository}#${f.prNumber} ${f.path}:${f.line}: ${f.title}`)}`);
  return [...lines, "", footer, ""].join("\n");
}

/** The digest as a self-contained, email-safe HTML document (inline styles, no scripts, no external assets). */
export function renderDigestHtml(data: DigestData, footer = "Generated by Prunae."): string {
  const title = escapeHtml(digestTitle(data));
  const body: string[] = [];
  if (data.truncated) body.push(`<p style="font-size:13px;color:#666">${TRUNCATED_NOTE}</p>`);
  for (const section of sections(data)) {
    body.push(`<h2 style="font-size:15px;margin:24px 0 8px;color:#111">${escapeHtml(section.title)}</h2>`);
    body.push('<table role="presentation" style="width:100%;border-collapse:collapse;font-size:13px">');
    for (const [label, value] of section.rows) {
      body.push(
        `<tr><td style="padding:6px 8px;border-top:1px solid #e5e5e5;color:#666;width:40%">${escapeHtml(label)}</td>` +
          `<td style="padding:6px 8px;border-top:1px solid #e5e5e5;color:#111;font-variant-numeric:tabular-nums">${escapeHtml(value)}</td></tr>`,
      );
    }
    body.push("</table>");
  }
  body.push('<h2 style="font-size:15px;margin:24px 0 8px;color:#111">Top findings</h2>');
  if (data.findings.top.length === 0) body.push('<p style="font-size:13px;color:#666">No high-severity findings this week.</p>');
  else {
    body.push('<ul style="font-size:13px;padding-left:18px;color:#111">');
    for (const f of data.findings.top) {
      body.push(
        `<li style="margin:4px 0"><strong>${escapeHtml(f.severity)}</strong> ${escapeHtml(f.repository)}#${f.prNumber} ` +
          `<code style="font-family:ui-monospace,monospace;font-size:12px">${escapeHtml(`${f.path}:${f.line}`)}</code> — ${escapeHtml(f.title)}</li>`,
      );
    }
    body.push("</ul>");
  }
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${title}</title></head>`,
    '<body style="margin:0;padding:24px;background:#fafafa;font-family:Geist,-apple-system,Segoe UI,Helvetica,Arial,sans-serif">',
    '<div style="max-width:640px;margin:0 auto;background:#fff;border:1px solid #e5e5e5;border-radius:8px;padding:24px">',
    `<h1 style="font-size:18px;margin:0 0 4px;color:#111">${title}</h1>`,
    ...body,
    `<p style="font-size:11px;color:#999;margin-top:24px">${escapeHtml(footer)}</p>`,
    "</div></body></html>",
  ].join("\n");
}

/** Median of `values` (`null` when empty). */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}
