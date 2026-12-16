/**
 * Deterministic "blast radius" walkthrough for the review summary: a small Mermaid `flowchart LR` of the changed
 * files (or, past the node cap, their directories) with the import edges between them, plus a compact changed-files
 * table. No LLM call: built from the parsed diff and the imports `resolveImports` found in the head-side sources.
 *
 * Mermaid is unforgiving, so every node has a generated id (`n0`, `n1`, …) and a double-quoted label restricted to a
 * safe character set; nothing from the diff is ever emitted unquoted.
 */
import { diffFilePath } from "./filter.ts";
import type { DiffFile } from "./types.ts";

export const DEFAULT_WALKTHROUGH_MAX_NODES = 12;
export const DEFAULT_WALKTHROUGH_MAX_EDGES = 24;
export const DEFAULT_WALKTHROUGH_MAX_ROWS = 25;

export interface BlastRadiusOptions {
  /** Resolved in-repo imports per changed path (`resolveImports` output). Edges to unchanged files are dropped. */
  imports?: Readonly<Record<string, readonly string[]>> | ReadonlyMap<string, readonly string[]>;
  /** Node cap of the diagram (default 12, never below 2). */
  maxNodes?: number;
  /** Edge cap of the diagram (default 24). */
  maxEdges?: number;
  /** Rows of the changed-files table (default 25). */
  maxRows?: number;
}

export type BlastNodeStatus = DiffFile["status"] | "mixed";

export interface BlastNode {
  id: string;
  label: string;
  /** Changed paths this node stands for. */
  paths: string[];
  additions: number;
  deletions: number;
  status: BlastNodeStatus;
}

export interface BlastRadius {
  nodes: BlastNode[];
  /** `[from, to]` node ids: `from` imports `to`. */
  edges: [string, string][];
  /** `file` when every node is one file, `directory` when files were folded into their directories. */
  granularity: "file" | "directory";
}

function dirOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "." : path.slice(0, slash);
}

/** Last `segments` path segments (`src/billing/invoice.ts` → `billing/invoice.ts`). */
function shortPath(path: string, segments = 2): string {
  const parts = path.split("/");
  return parts.length <= segments ? path : parts.slice(-segments).join("/");
}

/** Mermaid-safe label text: printable ASCII minus quotes, brackets, pipes, backticks and markup characters. */
export function mermaidLabel(text: string, max = 48): string {
  const safe = text
    .replace(/[^\x20-\x7E]/g, (c) => (c === "…" ? "..." : "_"))
    .replace(/["'`<>[\]{}()|#;&\\]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  const cut = safe.length > max ? `...${safe.slice(safe.length - (max - 3))}` : safe;
  return cut === "" ? "_" : cut;
}

function importsOf(options: BlastRadiusOptions, path: string): readonly string[] {
  const imports = options.imports;
  if (!imports) return [];
  if (imports instanceof Map) return (imports as ReadonlyMap<string, readonly string[]>).get(path) ?? [];
  return (imports as Readonly<Record<string, readonly string[]>>)[path] ?? [];
}

function churn(n: Pick<BlastNode, "additions" | "deletions">): number {
  return n.additions + n.deletions;
}

function mergeStatus(a: BlastNodeStatus, b: BlastNodeStatus): BlastNodeStatus {
  return a === b ? a : "mixed";
}

/** The diagram model: nodes (files, or directories past the cap) and import edges between them. */
export function buildBlastRadius(files: readonly DiffFile[], options: BlastRadiusOptions = {}): BlastRadius {
  const maxNodes = Math.max(2, options.maxNodes ?? DEFAULT_WALKTHROUGH_MAX_NODES);
  const maxEdges = Math.max(0, options.maxEdges ?? DEFAULT_WALKTHROUGH_MAX_EDGES);
  const byPath = new Map<string, DiffFile>();
  for (const f of files) if (!byPath.has(diffFilePath(f))) byPath.set(diffFilePath(f), f);
  const paths = [...byPath.keys()];

  // Group key per path: the path itself, or its directory when there are too many files.
  let granularity: BlastRadius["granularity"] = "file";
  let keyOf = (p: string) => p;
  if (paths.length > maxNodes) {
    granularity = "directory";
    keyOf = dirOf;
  }
  const groups = new Map<string, BlastNode>();
  for (const p of paths) {
    const f = byPath.get(p) as DiffFile;
    const key = keyOf(p);
    const node = groups.get(key);
    if (node) {
      node.paths.push(p);
      node.additions += f.additions;
      node.deletions += f.deletions;
      node.status = mergeStatus(node.status, f.status);
    } else {
      groups.set(key, { id: "", label: key, paths: [p], additions: f.additions, deletions: f.deletions, status: f.status });
    }
  }

  // Still over the cap: keep the busiest groups, fold the rest into one "other" node.
  let ordered = [...groups.values()];
  let otherNode: BlastNode | null = null;
  if (ordered.length > maxNodes) {
    ordered.sort((a, b) => churn(b) - churn(a) || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
    const keep = ordered.slice(0, maxNodes - 1);
    const rest = ordered.slice(maxNodes - 1);
    const other: BlastNode = {
      id: "",
      label: "",
      paths: rest.flatMap((n) => n.paths),
      additions: rest.reduce((n, r) => n + r.additions, 0),
      deletions: rest.reduce((n, r) => n + r.deletions, 0),
      status: rest.reduce<BlastNodeStatus>((s, r) => mergeStatus(s, r.status), rest[0]?.status ?? "modified"),
    };
    other.label = `${other.paths.length} more file${other.paths.length === 1 ? "" : "s"}`;
    otherNode = other;
    ordered = [...keep, other];
  } else {
    ordered.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  }

  const nodeOfPath = new Map<string, BlastNode>();
  ordered.forEach((node, i) => {
    node.id = `n${i}`;
    for (const p of node.paths) nodeOfPath.set(p, node);
    if (node !== otherNode) {
      node.label =
        granularity === "file"
          ? shortPath(node.label)
          : `${node.label === "." ? "(root)" : shortPath(node.label)}/ (${node.paths.length} file${node.paths.length === 1 ? "" : "s"})`;
    }
  });

  const edges: [string, string][] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    const from = nodeOfPath.get(p);
    if (!from) continue;
    for (const target of importsOf(options, p)) {
      const to = nodeOfPath.get(target);
      if (!to || to === from) continue;
      const key = `${from.id}>${to.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push([from.id, to.id]);
    }
  }
  edges.sort((a, b) => Number(a[0].slice(1)) - Number(b[0].slice(1)) || Number(a[1].slice(1)) - Number(b[1].slice(1)));
  return { nodes: ordered, edges: edges.slice(0, maxEdges), granularity };
}

const CLASS_DEFS: readonly string[] = [
  "classDef added fill:#dafbe1,stroke:#1a7f37,color:#0d1117",
  "classDef modified fill:#ddf4ff,stroke:#0969da,color:#0d1117",
  "classDef deleted fill:#ffebe9,stroke:#cf222e,color:#0d1117",
  "classDef renamed fill:#fff8c5,stroke:#9a6700,color:#0d1117",
  "classDef mixed fill:#f6f8fa,stroke:#57606a,color:#0d1117",
];

/** Mermaid source (no fence) of a blast radius. */
export function renderMermaidFlowchart(radius: BlastRadius): string {
  const lines = ["flowchart LR"];
  for (const n of radius.nodes) lines.push(`  ${n.id}["${mermaidLabel(`${n.label} +${n.additions}/-${n.deletions}`)}"]`);
  for (const [from, to] of radius.edges) lines.push(`  ${from} --> ${to}`);
  for (const def of CLASS_DEFS) lines.push(`  ${def}`);
  const byStatus = new Map<BlastNodeStatus, string[]>();
  for (const n of radius.nodes) byStatus.set(n.status, [...(byStatus.get(n.status) ?? []), n.id]);
  for (const [status, ids] of byStatus) lines.push(`  class ${ids.join(",")} ${status}`);
  return lines.join("\n");
}

function tableCell(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/`/g, "'").replace(/[\r\n]+/g, " ");
}

/** `| File | Change | Status |` table of changed files, busiest first. */
export function renderChangedFilesTable(files: readonly DiffFile[], maxRows = DEFAULT_WALKTHROUGH_MAX_ROWS): string {
  const rows = [...files].sort(
    (a, b) => b.additions + b.deletions - (a.additions + a.deletions) || (diffFilePath(a) < diffFilePath(b) ? -1 : 1),
  );
  const max = Math.max(1, maxRows);
  const lines = ["| File | Change | Status |", "| --- | --- | --- |"];
  for (const f of rows.slice(0, max)) {
    const path = f.status === "renamed" && f.oldPath !== f.newPath ? `${f.oldPath} → ${f.newPath}` : diffFilePath(f);
    lines.push(`| \`${tableCell(path)}\` | +${f.additions}/-${f.deletions} | ${f.isBinary ? `${f.status} (binary)` : f.status} |`);
  }
  if (rows.length > max) lines.push(`| …and ${rows.length - max} more | | |`);
  return lines.join("\n");
}

/**
 * The summary section: a Mermaid diagram plus the changed-files table (collapsed). Empty when fewer than two files
 * changed — a single file has no blast radius worth drawing.
 */
export function renderBlastRadiusWalkthrough(files: readonly DiffFile[], options: BlastRadiusOptions = {}): string {
  if (files.length < 2) return "";
  const radius = buildBlastRadius(files, options);
  const totals = files.reduce((t, f) => ({ add: t.add + f.additions, del: t.del + f.deletions }), { add: 0, del: 0 });
  const scope = radius.granularity === "directory" ? " (grouped by directory)" : "";
  return [
    `### Blast radius${scope}`,
    "",
    "```mermaid",
    renderMermaidFlowchart(radius),
    "```",
    "",
    "<details>",
    `<summary>${files.length} changed files · +${totals.add}/-${totals.del}</summary>`,
    "",
    renderChangedFilesTable(files, options.maxRows),
    "",
    "</details>",
  ].join("\n");
}
