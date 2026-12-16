import { FolderTree, MessageSquareText, PenLine, UsersRound } from "lucide-react";
import type { RuleSource } from "@/lib/use-rules-data";
import { cn } from "@/lib/utils";

const SOURCE_ICON = { manual: PenLine, feedback: MessageSquareText, "peer-recall": UsersRound } as const;
const SOURCE_TITLE: Record<RuleSource, string> = {
  manual: "Written by hand",
  feedback: "Proposed from PR feedback on findings",
  "peer-recall": "Proposed by the peer-recall evaluator",
};

/** Where a rule came from: `manual`, `feedback` or `peer-recall`. */
export function SourceBadge({ source }: { source: RuleSource }) {
  const Icon = SOURCE_ICON[source];
  return (
    <span
      title={SOURCE_TITLE[source]}
      className="inline-flex h-5 shrink-0 items-center gap-1 rounded border border-border px-1.5 font-mono text-[10.5px] whitespace-nowrap text-muted-foreground"
    >
      <Icon className="size-3" aria-hidden="true" />
      {source}
    </span>
  );
}

/** The path glob a rule is scoped to, or `Repo-wide`. */
export function PathGlobChip({ glob, className }: { glob?: string | undefined; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex h-5 max-w-full min-w-0 shrink items-center gap-1 rounded border px-1.5 font-mono text-[10.5px]",
        glob ? "border-border bg-muted/50 text-foreground" : "border-dashed border-border text-muted-foreground",
        className,
      )}
    >
      <FolderTree className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="truncate">{glob ?? "Repo-wide"}</span>
    </span>
  );
}

/** Renders inline backtick-wrapped code spans as subtle monospace pills. */
export function RuleText({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`)/g);
  return (
    <>
      {parts.map((part, index) => {
        if (part.length >= 2 && part.startsWith("`") && part.endsWith("`")) {
          return (
            <code key={index} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.88em] text-foreground">
              {part.slice(1, -1)}
            </code>
          );
        }
        return part;
      })}
    </>
  );
}
