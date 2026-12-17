import { useRef, type KeyboardEvent } from "react";
import { formatAgo } from "@/components/reviews/format";
import { LiveDot, LiveLabel } from "@/components/reviews/review-badges";
import { compareArms, formatPointDelta, type BacktestRun, type BacktestStatus } from "@/lib/use-quality-data";
import { cn } from "@/lib/utils";

const STATUS_LABEL: Record<BacktestStatus, string> = {
  queued: "Queued",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
};

export function BacktestStatusChip({ run }: { run: Pick<BacktestRun, "status" | "progress"> }) {
  const live = run.status === "running" || run.status === "queued";
  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1.5 rounded-md border px-1.5 text-[11px] font-medium whitespace-nowrap",
        live ? "border-ember/30 bg-ember-soft" : "border-border",
        run.status === "failed" && "text-destructive",
      )}
    >
      {live ? (
        <LiveDot />
      ) : (
        <span
          aria-hidden="true"
          className={cn("size-1.5 rounded-full", run.status === "failed" ? "bg-destructive" : "bg-success")}
        />
      )}
      {live ? (
        <LiveLabel className="text-[11px] font-medium">{STATUS_LABEL[run.status]}</LiveLabel>
      ) : (
        STATUS_LABEL[run.status]
      )}
      {live ? (
        <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
          {run.progress.done}/{run.progress.total}
        </span>
      ) : null}
    </span>
  );
}

export interface RunListProps {
  runs: readonly BacktestRun[];
  selectedId: string | null;
  onSelect: (runId: string) => void;
  now: number;
}

/** Backtest history, newest first. ↑/↓ move between runs instantly (no motion on keyboard navigation). */
export function RunList({ runs, selectedId, onSelect, now }: RunListProps) {
  const listRef = useRef<HTMLUListElement>(null);

  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("button[data-run]") ?? []);
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (index === -1) return;
    event.preventDefault();
    const next = items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length];
    next?.focus();
    const id = next?.dataset.run;
    if (id) onSelect(id);
  };

  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- roving focus for the run list
    <ul
      ref={listRef}
      aria-label="Backtest runs"
      className="m-0 flex list-none flex-col divide-y divide-border overflow-hidden rounded-xl border border-border bg-card p-0 self-start"
      onKeyDown={onKeyDown}
    >
      {runs.map((run) => {
        const selected = run.id === selectedId;
        const f1 = run.scoreA && run.scoreB ? { a: run.scoreA.f1, b: run.scoreB.f1 } : null;
        const verdict = f1 ? compareArms(f1.a, f1.b, "higher") : "flat";
        return (
          <li key={run.id}>
            <button
              type="button"
              data-run={run.id}
              aria-current={selected ? "true" : undefined}
              tabIndex={selected || (selectedId === null && run === runs[0]) ? 0 : -1}
              onClick={() => onSelect(run.id)}
              className={cn(
                "flex w-full flex-col gap-1 px-3 py-2.5 text-left outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset",
                selected ? "bg-accent/60 shadow-[inset_2px_0_0_var(--ember)]" : "hover:bg-accent/40",
              )}
            >
              <span className="flex w-full items-center gap-2">
                <span className="font-mono text-[12.5px] font-medium">{run.name}</span>
                <BacktestStatusChip run={run} />
                <span className="ml-auto font-mono text-[11px] text-muted-foreground tabular-nums">
                  {formatAgo(run.createdAt, now)}
                </span>
              </span>
              <span className="flex w-full items-center gap-2 text-[11.5px] text-muted-foreground">
                <span className="min-w-0 flex-1 truncate">
                  {run.configA.label} <span className="text-muted-foreground/60">vs</span> {run.configB.label}
                </span>
                {f1 ? (
                  <span
                    className={cn(
                      "shrink-0 font-mono text-[11px] tabular-nums",
                      verdict === "improved" && "text-success",
                      verdict === "regressed" && "text-destructive",
                    )}
                    title="F1 delta, B vs A"
                  >
                    F1 {formatPointDelta(f1.a, f1.b)}
                  </span>
                ) : null}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
