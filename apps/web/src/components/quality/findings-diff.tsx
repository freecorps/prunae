import { X } from "lucide-react";
import { useMemo, useState } from "react";
import { SeverityMark, Tag } from "@/components/reviews/review-badges";
import { SEVERITIES } from "@/components/reviews/types";
import {
  diffMatrix,
  type BacktestFixture,
  type DiffKind,
  type DiffTruth,
  type FindingDiffRow,
} from "@/lib/use-quality-data";
import { cn } from "@/lib/utils";

const KINDS: readonly { id: DiffKind; label: string; hint: string }[] = [
  { id: "matched", label: "Matched", hint: "Raised by both arms" },
  { id: "new", label: "New in B", hint: "Only B raised it" },
  { id: "dropped", label: "Dropped by B", hint: "Only A raised it" },
];

const TRUTHS: readonly { id: DiffTruth; label: string }[] = [
  { id: "tp", label: "True positive" },
  { id: "fp", label: "False positive" },
];

/** Whether a cell is good news for B: new true positives and dropped noise are; the opposite moves are not. */
function cellTone(kind: DiffKind, truth: DiffTruth): "good" | "bad" | "neutral" {
  if (kind === "matched") return "neutral";
  if (kind === "new") return truth === "tp" ? "good" : "bad";
  return truth === "tp" ? "bad" : "good";
}

const TONE_TEXT = { good: "text-success", bad: "text-destructive", neutral: "text-foreground" } as const;

interface Filter {
  kind: DiffKind;
  truth: DiffTruth;
}

export interface FindingsDiffProps {
  rows: readonly FindingDiffRow[];
  fixtures: readonly BacktestFixture[];
}

/**
 * Where B's findings moved relative to A's: a 2×3 matrix (matched / new / dropped × true / false positive) whose
 * cells filter the list of findings below it.
 */
export function FindingsDiff({ rows, fixtures }: FindingsDiffProps) {
  const [filter, setFilter] = useState<Filter | null>(null);
  const matrix = useMemo(() => diffMatrix(rows), [rows]);
  const fixtureById = useMemo(() => new Map(fixtures.map((f) => [f.id, f])), [fixtures]);
  const visible = useMemo(() => {
    const list = filter ? rows.filter((r) => r.kind === filter.kind && r.truth === filter.truth) : rows;
    return [...list].sort(
      (a, b) =>
        KINDS.findIndex((k) => k.id === a.kind) - KINDS.findIndex((k) => k.id === b.kind) ||
        Number(a.truth === "fp") - Number(b.truth === "fp") ||
        SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity),
    );
  }, [rows, filter]);

  const filterLabel = filter
    ? `${KINDS.find((k) => k.id === filter.kind)?.label} · ${TRUTHS.find((t) => t.id === filter.truth)?.label}`
    : null;

  return (
    <div>
      <table className="w-full table-fixed border-b border-border text-[12.5px]" aria-label="Findings diff matrix">
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className="w-[22%] py-2 pl-4">
              <span className="sr-only">Ground truth</span>
            </th>
            {KINDS.map((kind) => (
              <th key={kind.id} scope="col" className="py-2 pr-2 text-left font-normal">
                <span className="block text-[12px] font-medium">{kind.label}</span>
                <span className="block text-[11px] text-muted-foreground">{kind.hint}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {TRUTHS.map((truth) => (
            <tr key={truth.id} className="border-b border-border/60 last:border-0">
              <th scope="row" className="py-1.5 pl-4 text-left text-[12px] font-normal text-muted-foreground">
                {truth.label}
              </th>
              {KINDS.map((kind) => {
                const count = matrix[kind.id][truth.id];
                const active = filter?.kind === kind.id && filter.truth === truth.id;
                const tone = cellTone(kind.id, truth.id);
                return (
                  <td key={kind.id} className="py-1 pr-2">
                    <button
                      type="button"
                      aria-pressed={active}
                      aria-label={`${kind.label}, ${truth.label}: ${count}`}
                      disabled={count === 0}
                      onClick={() => setFilter(active ? null : { kind: kind.id, truth: truth.id })}
                      className={cn(
                        "pressable flex h-9 w-full items-center rounded-md border px-2.5 text-left outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-default disabled:opacity-50",
                        active ? "border-ember/50 bg-ember-soft" : "border-transparent hover:bg-accent/60",
                      )}
                    >
                      <span
                        className={cn(
                          "font-mono text-[17px] tracking-tight tabular-nums",
                          count > 0 && TONE_TEXT[tone],
                        )}
                      >
                        {count}
                      </span>
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>

      <div className="flex h-9 items-center gap-2 border-b border-border px-4 text-[12px] text-muted-foreground">
        <span className="font-mono tabular-nums">{visible.length}</span>
        <span>{visible.length === 1 ? "finding" : "findings"}</span>
        {filterLabel ? (
          <button
            type="button"
            onClick={() => setFilter(null)}
            className="pressable ml-1 inline-flex h-5 items-center gap-1 rounded border border-border px-1.5 text-[11px] text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            {filterLabel}
            <X className="size-3" aria-hidden="true" />
            <span className="sr-only">Clear filter</span>
          </button>
        ) : null}
      </div>

      {visible.length === 0 ? (
        <p className="px-4 py-8 text-center text-[12.5px] text-muted-foreground">
          No findings scored yet. Rows appear as fixtures finish.
        </p>
      ) : (
        <ul aria-label="Diffed findings" className="m-0 max-h-[320px] list-none overflow-y-auto p-0">
          {visible.map((row) => {
            const fixture = fixtureById.get(row.fixtureId);
            const tone = cellTone(row.kind, row.truth);
            return (
              <li
                key={row.id}
                className="flex items-center gap-2.5 border-b border-border/50 px-4 py-1.5 text-[12.5px] last:border-0"
              >
                <SeverityMark severity={row.severity} />
                <span className="min-w-0 flex-1 truncate">{row.title}</span>
                <span className="hidden min-w-0 max-w-[38%] truncate font-mono text-[11px] text-muted-foreground md:block">
                  {row.path}:{row.line}
                </span>
                {fixture ? (
                  <span className="hidden shrink-0 font-mono text-[11px] text-muted-foreground lg:block">
                    #{fixture.prNumber}
                  </span>
                ) : null}
                <Tag tone={tone === "good" ? "ember" : tone === "bad" ? "warn" : "muted"}>
                  {row.kind === "new" ? "new" : row.kind === "dropped" ? "dropped" : "matched"}
                </Tag>
                <Tag>{row.truth}</Tag>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
