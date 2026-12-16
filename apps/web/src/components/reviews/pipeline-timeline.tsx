import { Check, FileSearch, Network, PenLine, Send, ShieldCheck, TriangleAlert, X } from "lucide-react";
import {
  ChainOfThought,
  ChainOfThoughtContent,
  ChainOfThoughtHeader,
  ChainOfThoughtSearchResult,
  ChainOfThoughtSearchResults,
  ChainOfThoughtStep,
} from "@/components/ai-elements/chain-of-thought";
import { TaskItemFile } from "@/components/ai-elements/task";
import { cn } from "@/lib/utils";
import { formatDuration, STAGES, stageStates, type StageId, type StageState } from "./format";
import { LiveDot, LiveLabel, Tag } from "./review-badges";
import type { ReviewDetail, ReviewPartRow } from "./types";

/* -------------------------------------------------------------------------------------------------------------------
 * Stage strip: prepare → parts → critique → publish
 * ----------------------------------------------------------------------------------------------------------------- */

const STAGE_RUNNING_LABEL: Record<StageId, string> = {
  prepare: "Preparing",
  parts: "Reviewing",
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
      return parts.length > 0 ? `${done}/${parts.length} parts` : "no parts";
    }
    case "critique": {
      const graded = findings.filter((f) => f.critiqueGrade !== undefined).length;
      return graded > 0 ? `${graded} graded` : "self-critique";
    }
    case "publish":
      return review.findingsPosted > 0 ? `${review.findingsPosted} posted` : "review + check run";
  }
}

export function StageStrip({ detail }: { detail: ReviewDetail }) {
  const states = stageStates(detail);
  return (
    <ol aria-label="Pipeline stages" className="grid grid-cols-4 gap-0">
      {STAGES.map((stage, index) => {
        const state = states[stage.id];
        const next = STAGES[index + 1];
        return (
          <li
            key={stage.id}
            aria-label={`${stage.label}: ${state}`}
            data-state={state}
            className="relative min-w-0 pr-3"
          >
            <div className="flex items-center gap-2">
              <StageIcon state={state} />
              {next ? <StageConnector filled={state === "done"} /> : null}
            </div>
            <p className="mt-2 text-[12px] font-medium">
              {state === "active" ? (
                <LiveLabel className="text-[12px] font-medium">{STAGE_RUNNING_LABEL[stage.id]}</LiveLabel>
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
            <p className="truncate font-mono text-[11px] text-muted-foreground tabular-nums">
              {stageCaption(stage.id, detail)}
            </p>
          </li>
        );
      })}
    </ol>
  );
}

function StageIcon({ state }: { state: StageState }) {
  const base = "inline-flex size-4.5 shrink-0 items-center justify-center rounded-full border";
  switch (state) {
    case "done":
      return (
        <span className={cn(base, "border-foreground/80 bg-foreground text-background")}>
          <Check className="size-2.5" strokeWidth={3} aria-hidden="true" />
        </span>
      );
    case "active":
      return (
        <span className={cn(base, "border-ember/50 bg-ember-soft")}>
          <LiveDot pulse />
        </span>
      );
    case "failed":
      return (
        <span className={cn(base, "border-destructive/50 text-destructive")}>
          <X className="size-2.5" strokeWidth={3} aria-hidden="true" />
        </span>
      );
    case "pending":
      return <span className={cn(base, "border-dashed border-border")} />;
  }
}

/** Hairline between stages; it fills (scaleX, compositor-only) when the stage before it completes. */
function StageConnector({ filled }: { filled: boolean }) {
  return (
    <span aria-hidden="true" className="relative h-px flex-1 overflow-hidden bg-border">
      <span
        className="absolute inset-0 origin-left bg-foreground/70 transition-transform duration-300 ease-[var(--ease-out-strong)] motion-reduce:transition-none"
        style={{ transform: `scaleX(${filled ? 1 : 0})` }}
      />
    </span>
  );
}

/* -------------------------------------------------------------------------------------------------------------------
 * Part cards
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

export function PartCards({ parts, critiqued }: { parts: readonly ReviewPartRow[]; critiqued: boolean }) {
  if (parts.length === 0) {
    return <p className="text-[12px] text-muted-foreground">No parts were planned for this review.</p>;
  }
  return (
    <ul aria-label="Review parts" className="grid gap-2 sm:grid-cols-2">
      {parts.map((part) => (
        <li key={part.id}>
          <PartCard part={part} critiqued={critiqued} />
        </li>
      ))}
    </ul>
  );
}

function PartCard({ part, critiqued }: { part: ReviewPartRow; critiqued: boolean }) {
  const running = part.status === "running";
  const pending = part.status === "pending";
  const shown = part.files.slice(0, 3);
  const more = part.files.length - shown.length;

  return (
    <article
      aria-label={`Part ${part.partIndex + 1}`}
      data-status={part.status}
      className={cn(
        "rounded-lg border bg-card p-3 transition-colors duration-200",
        running ? "border-ember/40" : "border-border",
        pending && "bg-transparent",
      )}
    >
      <header className="flex items-center gap-2">
        <span className="font-mono text-[11px] text-muted-foreground tabular-nums">Part {part.partIndex + 1}</span>
        <span className="text-[12px]">
          {running ? (
            <span className="inline-flex items-center gap-1.5">
              <LiveDot />
              <LiveLabel className="text-[12px]">Reviewing</LiveLabel>
            </span>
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
        <span className="ml-auto flex items-center gap-1">
          {part.hedged ? (
            <Tag tone="ember" title="A hedge call raced the slow one; the first answer won">
              hedged
            </Tag>
          ) : null}
          {part.degraded ? (
            <Tag tone="warn" title="Answered by the non-thinking fallback model">
              degraded
            </Tag>
          ) : null}
        </span>
      </header>

      <div className="mt-2.5 flex flex-wrap gap-1">
        {shown.map((file) => (
          <TaskItemFile
            key={file}
            title={file}
            className="h-5 rounded border-border bg-muted/50 px-1.5 font-mono text-[10.5px]"
          >
            {basename(file)}
          </TaskItemFile>
        ))}
        {more > 0 ? <span className="self-center font-mono text-[10.5px] text-muted-foreground">+{more}</span> : null}
      </div>

      <dl className="mt-2.5 flex items-center gap-3 font-mono text-[11px] text-muted-foreground tabular-nums">
        <div className="flex gap-1">
          <dt>lookups</dt>
          <dd className="text-foreground">{part.lookupCalls}</dd>
        </div>
        <div className="flex gap-1">
          <dt>drafts</dt>
          <dd className="text-foreground">{part.findingsDrafted}</dd>
        </div>
        <div className="ml-auto flex gap-1">
          <dt className="sr-only">duration</dt>
          <dd>{part.durationMs !== undefined ? formatDuration(part.durationMs) : running ? "…" : "—"}</dd>
        </div>
      </dl>

      {part.error ? <p className="mt-2 text-[11.5px] leading-snug text-muted-foreground">{part.error}</p> : null}

      {!pending && part.status !== "failed" ? <PartTrail part={part} critiqued={critiqued} /> : null}
    </article>
  );
}

/**
 * A part's two-call trail as AI Elements' chain of thought: Turn 1 (lookups offered as tools) → the deterministic
 * parallel lookups → Turn 2 (submit only) → the review-wide self-critique. Open by default while the part runs.
 */
function PartTrail({ part, critiqued }: { part: ReviewPartRow; critiqued: boolean }) {
  const running = part.status === "running";
  const lookups = part.lookups ?? [];
  const lookupsDone = !running || lookups.length > 0;
  return (
    <ChainOfThought defaultOpen={running} className="mt-2.5 max-w-none space-y-0 border-t border-border pt-2">
      <ChainOfThoughtHeader className="text-[11.5px] [&>svg:first-child]:hidden">Trail</ChainOfThoughtHeader>
      <ChainOfThoughtContent className="mt-2 space-y-2.5 motion-reduce:animate-none">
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
                  className="h-5 rounded border border-border bg-transparent px-1.5 font-mono text-[10.5px]"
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
          label="Self-critique"
          description={critiqued ? "Drafts graded proven / likely against the code" : "Runs once every part is in"}
        />
      </ChainOfThoughtContent>
    </ChainOfThought>
  );
}
