import { Copy, FileX2 } from "lucide-react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { formatCost, formatInt, shortSha } from "./format";
import { Tag } from "./review-badges";
import type { ReviewDetail, TokenTotals } from "./types";

export interface DiagnosticsSheetProps {
  detail: ReviewDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const TOKEN_ROWS: readonly { key: keyof TokenTotals; label: string; tone: string }[] = [
  { key: "input", label: "Input", tone: "bg-foreground/70" },
  { key: "cached", label: "Cached", tone: "bg-foreground/35" },
  { key: "output", label: "Output", tone: "bg-ember" },
  { key: "reasoning", label: "Reasoning", tone: "bg-ember/50" },
];

/**
 * What the review left out and what it cost: skipped files with reasons, `stage_left_out` notices, the token split
 * and the R2 trace key. A drawer (opened occasionally), so it keeps the standard sheet slide; Esc closes it.
 */
export function DiagnosticsSheet({ detail, open, onOpenChange }: DiagnosticsSheetProps) {
  const { review, diagnostics } = detail;
  const tokens = review.tokens;
  const max = Math.max(1, ...TOKEN_ROWS.map((row) => tokens[row.key]));
  const total = tokens.input + tokens.output + tokens.reasoning;
  const skippedUnlisted = Math.max(0, review.filesSkipped - diagnostics.skipped.length);

  const copyTrace = async () => {
    if (!review.r2TraceKey) return;
    try {
      await navigator.clipboard.writeText(review.r2TraceKey);
      toast.success("Trace key copied");
    } catch {
      toast.error("Clipboard is not available here");
    }
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="w-full gap-0 overflow-y-auto data-[state=closed]:duration-200 data-[state=open]:duration-300 motion-reduce:data-[state=closed]:animate-none motion-reduce:data-[state=open]:animate-none sm:max-w-md"
      >
        <SheetHeader className="border-b border-border px-5 py-4">
          <SheetTitle className="text-[15px]">Diagnostics</SheetTitle>
          <SheetDescription className="font-mono text-[11.5px]">
            {review.repoFullName} #{review.prNumber} · {shortSha(review.headSha)}
          </SheetDescription>
        </SheetHeader>

        <div className="space-y-6 px-5 py-5">
          <Section title="Skipped files" count={review.filesSkipped}>
            {diagnostics.skipped.length === 0 && skippedUnlisted === 0 ? (
              <Empty>Every changed file was reviewed.</Empty>
            ) : (
              <ul className="divide-y divide-border rounded-lg border border-border">
                {diagnostics.skipped.map((file) => (
                  <li key={file.path} className="flex items-center gap-2 px-2.5 py-1.5">
                    <FileX2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]" title={file.path}>
                      {file.path}
                    </span>
                    <span className="shrink-0 text-[11.5px] text-muted-foreground">{file.reason}</span>
                  </li>
                ))}
                {skippedUnlisted > 0 ? (
                  <li className="px-2.5 py-1.5 text-[11.5px] text-muted-foreground">
                    {skippedUnlisted} more listed in the trace
                  </li>
                ) : null}
              </ul>
            )}
          </Section>

          <Section title="Stage notices" count={diagnostics.notices.length}>
            {diagnostics.notices.length === 0 ? (
              <Empty>No stage left work out.</Empty>
            ) : (
              <ul className="space-y-2">
                {diagnostics.notices.map((notice) => (
                  <li key={`${notice.stage}:${notice.message}`} className="rounded-lg border border-border px-2.5 py-2">
                    <div className="flex items-center gap-1.5">
                      <Tag tone="warn">stage_left_out</Tag>
                      <Tag>{notice.stage}</Tag>
                    </div>
                    <p className="mt-1.5 text-[12px] leading-snug">{notice.message}</p>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <Section title="Tokens">
            <dl aria-label="Token breakdown" className="space-y-2">
              {TOKEN_ROWS.map((row) => (
                <div key={row.key} className="grid grid-cols-[72px_1fr_auto] items-center gap-3">
                  <dt className="text-[12px] text-muted-foreground">{row.label}</dt>
                  <span aria-hidden="true" className="relative h-1 overflow-hidden rounded-full bg-muted">
                    <span
                      className={cn("absolute inset-0 origin-left rounded-full", row.tone)}
                      style={{ transform: `scaleX(${tokens[row.key] / max})` }}
                    />
                  </span>
                  <dd className="text-right font-mono text-[12px] tabular-nums">{formatInt(tokens[row.key])}</dd>
                </div>
              ))}
            </dl>
            <p className="mt-3 flex justify-between border-t border-border pt-2 font-mono text-[11.5px] text-muted-foreground tabular-nums">
              <span>{formatInt(total)} billed tokens</span>
              <span>{formatCost(review.estimatedUsd, review.estimatedPlanCredits)}</span>
            </p>
          </Section>

          <Section title="Trace">
            {review.r2TraceKey ? (
              <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 py-1 pr-1 pl-2.5">
                <code className="min-w-0 flex-1 truncate font-mono text-[11.5px]" title={review.r2TraceKey}>
                  {review.r2TraceKey}
                </code>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="pressable h-7 gap-1.5 px-2 text-[12px]"
                  onClick={() => void copyTrace()}
                >
                  <Copy className="size-3.5" aria-hidden="true" />
                  Copy key
                </Button>
              </div>
            ) : (
              <Empty>No trace was written for this run.</Empty>
            )}
            {review.error ? (
              <p className="mt-3 rounded-lg border border-destructive/30 bg-destructive/5 px-2.5 py-2 text-[12px] text-destructive">
                {review.error}
              </p>
            ) : null}
          </Section>
        </div>
      </SheetContent>
    </Sheet>
  );
}

function Section({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h3 className="mb-2 flex items-center gap-2 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
        {title}
        {count !== undefined ? <span className="font-mono tabular-nums">{count}</span> : null}
      </h3>
      {children}
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="text-[12px] text-muted-foreground">{children}</p>;
}
