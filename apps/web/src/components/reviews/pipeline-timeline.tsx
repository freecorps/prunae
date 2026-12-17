import { Check, ChevronDown, FileSearch, Network, PenLine, Send, ShieldCheck, TriangleAlert, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  ChainOfThought,
  ChainOfThoughtContent,
  ChainOfThoughtSearchResult,
  ChainOfThoughtSearchResults,
  ChainOfThoughtStep,
} from "@/components/ai-elements/chain-of-thought";
import { cn } from "@/lib/utils";
import { formatDuration, reviewDurationMs, STAGES, stageStates, type StageId, type StageState } from "./format";
import { LiveDot, LiveLabel, Tag } from "./review-badges";
import type { ReviewDetail, ReviewPartRow } from "./types";

/* -------------------------------------------------------------------------------------------------------------------
 * Timeline: prepare → parts → critique → publish, top to bottom (a CI log, not a stepper)
 * ----------------------------------------------------------------------------------------------------------------- */

const STAGE_RUNNING_LABEL: Record<StageId, string> = {
  prepare: "Preparing",
  parts: "Reviewing parts",
  critique: "Critiquing",
  publish: "Publishing",
};

function stageCaption(id: StageId, detail: ReviewDetail): string {
  const { review, parts, findings } = detail;
  switch (id) {
    case "prepare":
      return `${review.filesChanged} files · ${review.filesSkipped} skipped`;
    case "parts": {
      const done = parts.filter((p) => p.status === "completed" || p.status === "degraded").length;
      return parts.length > 0 ? `${done}/${parts.length} parts` : "no parts planned";
    }
    case "critique": {
      const graded = findings.filter((f) => f.critiqueGrade !== undefined).length;
      return graded > 0 ? `${graded} verified` : "verifier";
    }
    case "publish":
      return review.findingsPosted > 0 ? `${review.findingsPosted} posted` : "review + check run";
  }
}

/** What the right-hand column can say honestly: parts run in parallel, so the slowest one bounds the stage. */
function stageTiming(id: StageId, state: StageState, detail: ReviewDetail, now: number): string | null {
  if (id === "parts") {
    const longest = Math.max(0, ...detail.parts.map((p) => p.durationMs ?? 0));
    return longest > 0 ? formatDuration(longest) : null;
  }
  if (id === "publish" && state === "done") return `total ${formatDuration(reviewDurationMs(detail.review, now))}`;
  return null;
}

export function PipelineTimeline({ detail, now }: { detail: ReviewDetail; now: number }) {
  const states = stageStates(detail);
  return (
    <ol aria-label="Pipeline stages" className="m-0 list-none p-0">
      {STAGES.map((stage, index) => {
        const state = states[stage.id];
        const last = index === STAGES.length - 1;
        const timing = stageTiming(stage.id, state, detail, now);
        return (
          <li
            key={stage.id}
            aria-label={`${stage.label}: ${state}`}
            data-state={state}
            className="relative grid grid-cols-[18px_minmax(0,1fr)] gap-x-3 pb-5 last:pb-0"
          >
            {last ? null : (
              <span
                aria-hidden="true"
                className={cn(
                  "absolute top-[22px] bottom-1 left-[8.5px] w-px",
                  state === "done" ? "bg-foreground/45" : "bg-border",
                )}
              />
            )}
            <StageNode state={state} />
            <div className="min-w-0">
              <div className="flex min-h-[18px] items-baseline gap-3">
                <p className="text-[13px] leading-[18px] font-medium">
                  {state === "active" ? (
                    <LiveLabel className="text-[13px] font-medium">{STAGE_RUNNING_LABEL[stage.id]}</LiveLabel>
                  ) : (
                    <span
                      className={cn(
                        state === "pending" && "text-muted-foreground",
                        state === "failed" && "text-destructive",
                      )}
                    >
                      {stage.label}
                    </span>
                  )}
                </p>
                {timing ? (
                  <span className="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                    {timing}
                  </span>
                ) : null}
              </div>
              <p className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {stageCaption(stage.id, detail)}
              </p>
              {stage.id === "parts" && detail.parts.length > 0 ? (
                <PartRows parts={detail.parts} critiqued={states.critique === "done"} />
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function StageNode({ state }: { state: StageState }) {
  const base = "relative z-[1] inline-flex size-[18px] shrink-0 items-center justify-center rounded-full border";
  switch (state) {
    case "done":
      return (
        <span className={cn(base, "border-foreground bg-foreground text-background")}>
          <Check className="size-2.5" strokeWidth={3.5} aria-hidden="true" />
        </span>
      );
    case "active":
      return (
        <span className={cn(base, "border-ember/55 bg-background")}>
          <LiveDot pulse />
        </span>
      );
    case "failed":
      return (
        <span className={cn(base, "border-destructive/60 bg-destructive/10 text-destructive")}>
          <X className="size-2.5" strokeWidth={3.5} aria-hidden="true" />
        </span>
      );
    case "pending":
      return <span className={cn(base, "border-dashed border-muted-foreground/40 bg-background")} />;
  }
}

/* -------------------------------------------------------------------------------------------------------------------
 * Parts: one bordered table nested in the Parts stage; every row expands to its trail
 * ----------------------------------------------------------------------------------------------------------------- */

const PART_STATUS_LABEL: Record<ReviewPartRow["status"], string> = {
  pending: "Queued",
  running: "Reviewing",
  completed: "Done",
  degraded: "Done · fallback",
  failed: "Left out",
};

function basename(path: string): string {
  return path.split("/").pop() ?? path;
}

function PartRows({ parts, critiqued }: { parts: readonly ReviewPartRow[]; critiqued: boolean }) {
  return (
    <ul
      aria-label="Review parts"
      className="@container mt-3 divide-y divide-border overflow-hidden rounded-lg border border-border bg-card"
    >
      {parts.map((part) => (
        <li key={part.id}>
          <PartRow part={part} critiqued={critiqued} />
        </li>
      ))}
    </ul>
  );
}

function PartRow({ part, critiqued }: { part: ReviewPartRow; critiqued: boolean }) {
  const running = part.status === "running";
  const pending = part.status === "pending";
  const expandable = !pending && part.status !== "failed";
  const [open, setOpen] = useState(running);
  // The trail follows the part while it runs (opens when it starts, folds when it ends) until the reader toggles it.
  const touched = useRef(false);
  useEffect(() => {
    if (!touched.current) setOpen(running);
  }, [running]);
  const toggle = (next: boolean) => {
    touched.current = true;
    setOpen(next);
  };
  const shown = part.files.slice(0, 2);
  const more = part.files.length - shown.length;

  const summary = (
    <>
      <PartIcon part={part} />
      <span className="flex min-w-0 items-baseline gap-2 text-[12.5px] whitespace-nowrap">
        <span className="font-mono text-[11px] text-muted-foreground tabular-nums">Part {part.partIndex + 1}</span>
        {running ? (
          <LiveLabel className="text-[12.5px]">Reviewing</LiveLabel>
        ) : (
          <span
            className={cn(
              pending && "text-muted-foreground",
              part.status === "failed" && "text-destructive",
              part.status === "degraded" && "text-amber-700 dark:text-amber-300",
            )}
          >
            {PART_STATUS_LABEL[part.status]}
          </span>
        )}
      </span>
      <span className="hidden min-w-0 items-center gap-1 overflow-hidden @xl:flex">
        {shown.map((file) => (
          <span
            key={file}
            title={file}
            className="inline-flex h-5 min-w-0 shrink items-center truncate rounded border border-border bg-muted/50 px-1.5 font-mono text-[11px] text-foreground/90"
          >
            {basename(file)}
          </span>
        ))}
        {more > 0 ? (
          <span className="shrink-0 font-mono text-[11px] text-muted-foreground" title={part.files.slice(2).join("\n")}>
            +{more}
          </span>
        ) : null}
      </span>
      <dl className="flex items-center gap-2.5 justify-self-end font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums">
        <div className="hidden gap-1 @md:flex">
          <dt>lookups</dt>
          <dd className="text-foreground">{part.lookupCalls}</dd>
        </div>
        <div className="hidden gap-1 @md:flex">
          <dt>drafts</dt>
          <dd className="text-foreground">{part.findingsDrafted}</dd>
        </div>
        <div className="w-12 text-right">
          <dt className="sr-only">duration</dt>
          <dd>{part.durationMs !== undefined ? formatDuration(part.durationMs) : running ? "…" : "—"}</dd>
        </div>
      </dl>
      <span className="flex w-3.5 justify-end">
        {expandable ? (
          <ChevronDown
            aria-hidden="true"
            className={cn(
              "size-3.5 text-muted-foreground transition-transform duration-150 ease-[var(--ease-out-strong)] motion-reduce:transition-none",
              open && "rotate-180",
            )}
          />
        ) : null}
      </span>
    </>
  );

  const rowClass = "grid w-full grid-cols-[16px_auto_minmax(0,1fr)_auto_14px] items-center gap-x-3 px-3 py-2 text-left";

  return (
    <article aria-label={`Part ${part.partIndex + 1}`} data-status={part.status}>
      {expandable ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => toggle(!open)}
          className={cn(
            rowClass,
            "outline-none transition-colors duration-100 hover:bg-accent/40 focus-visible:bg-accent/60",
          )}
        >
          {summary}
        </button>
      ) : (
        <div className={rowClass}>{summary}</div>
      )}

      {part.degraded || part.hedged || part.error ? (
        <div className="-mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 px-3 pb-2 pl-10 text-[11.5px] leading-snug text-muted-foreground">
          {part.degraded ? (
            <Tag tone="warn" title="Answered by the non-thinking fallback model">
              degraded
            </Tag>
          ) : null}
          {part.hedged ? (
            <Tag tone="ember" title="A hedge call raced the slow one; the first answer won">
              hedged
            </Tag>
          ) : null}
          {part.error ? (
            <span className={cn(part.status === "failed" && "text-destructive/90")}>{part.error}</span>
          ) : null}
        </div>
      ) : null}

      {expandable ? <PartTrail part={part} critiqued={critiqued} open={open} onOpenChange={toggle} /> : null}
    </article>
  );
}

function PartIcon({ part }: { part: ReviewPartRow }) {
  const base = "inline-flex size-4 items-center justify-center rounded-full";
  switch (part.status) {
    case "completed":
      return (
        <span className={cn(base, "bg-foreground text-background")}>
          <Check className="size-2.5" strokeWidth={3.5} aria-hidden="true" />
        </span>
      );
    case "degraded":
      return (
        <span className={cn(base, "bg-amber-500/15 text-amber-700 dark:text-amber-300")}>
          <TriangleAlert className="size-2.5" strokeWidth={2.75} aria-hidden="true" />
        </span>
      );
    case "running":
      return (
        <span className={cn(base, "border border-ember/55")}>
          <LiveDot />
        </span>
      );
    case "failed":
      return (
        <span className={cn(base, "bg-destructive/12 text-destructive")}>
          <X className="size-2.5" strokeWidth={3.5} aria-hidden="true" />
        </span>
      );
    case "pending":
      return <span className={cn(base, "border border-dashed border-muted-foreground/45")} />;
  }
}

/**
 * A part's two-call trail as AI Elements' chain of thought: Turn 1 (lookups offered as tools) → the deterministic
 * parallel lookups → Turn 2 (submit only) → the per-finding verifier. Open by default while the part runs.
 */
function PartTrail({
  part,
  critiqued,
  open,
  onOpenChange,
}: {
  part: ReviewPartRow;
  critiqued: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const running = part.status === "running";
  const lookups = part.lookups ?? [];
  const lookupsDone = !running || lookups.length > 0;
  return (
    <ChainOfThought open={open} onOpenChange={onOpenChange} className="max-w-none space-y-0">
      <ChainOfThoughtContent className="mt-0 space-y-2.5 border-t border-border bg-muted/20 px-3 py-3 pl-10 motion-reduce:animate-none">
        <ChainOfThoughtStep
          icon={PenLine}
          status="complete"
          className="text-[12px] motion-reduce:animate-none"
          label="Turn 1 · draft"
          description="read_file and find_usages offered as tools"
        />
        <ChainOfThoughtStep
          icon={FileSearch}
          status={running && lookups.length > 0 ? "active" : lookupsDone ? "complete" : "pending"}
          className="text-[12px] motion-reduce:animate-none"
          label={`Lookups · ${part.lookupCalls} in parallel`}
        >
          {lookups.length > 0 ? (
            <ChainOfThoughtSearchResults>
              {lookups.map((lookup) => (
                <ChainOfThoughtSearchResult
                  key={`${lookup.tool}:${lookup.target}`}
                  className="h-5 rounded border border-border bg-transparent px-1.5 font-mono text-[11px]"
                >
                  {lookup.tool === "read_file" ? (
                    <FileSearch className="size-3" aria-hidden="true" />
                  ) : (
                    <Network className="size-3" aria-hidden="true" />
                  )}
                  <span className="text-muted-foreground">{lookup.tool}</span>
                  {lookup.tool === "read_file" ? basename(lookup.target) : lookup.target}
                </ChainOfThoughtSearchResult>
              ))}
            </ChainOfThoughtSearchResults>
          ) : null}
        </ChainOfThoughtStep>
        {part.degraded ? (
          <ChainOfThoughtStep
            icon={TriangleAlert}
            status="complete"
            className="text-[12px] motion-reduce:animate-none"
            label="Fallback · non-thinking model"
            description="The thinking call missed its deadline"
          />
        ) : null}
        <ChainOfThoughtStep
          icon={Send}
          status={running ? "pending" : "complete"}
          className="text-[12px] motion-reduce:animate-none"
          label={
            running
              ? "Turn 2 · submit"
              : `Turn 2 · ${part.findingsDrafted} ${part.findingsDrafted === 1 ? "draft" : "drafts"} submitted`
          }
        />
        <ChainOfThoughtStep
          icon={ShieldCheck}
          status={critiqued ? "complete" : "pending"}
          className="text-[12px] motion-reduce:animate-none"
          label="Verifier"
          description={
            critiqued
              ? "Each draft investigated and confirmed, refuted or left undetermined"
              : "Runs once every part is in"
          }
        />
      </ChainOfThoughtContent>
    </ChainOfThought>
  );
}
