import { FolderTree, MessageSquareText, PenLine, UsersRound } from "lucide-react";
import { InlineCode } from "@/components/common/inline-code";
import type { RuleSource } from "@/lib/use-rules-data";
import { cn } from "@/lib/utils";

const SOURCE_ICON = { manual: PenLine, feedback: MessageSquareText, "peer-recall": UsersRound } as const;
const SOURCE_TITLE: Record<RuleSource, string> = {
  manual: "Written by hand",
  feedback: "Proposed from PR feedback on findings",
  "peer-recall": "Proposed by the peer-recall evaluator",
};

/** Where a rule came from: `manual`, `feedback` or `peer-recall`. */
export function SourceBadge({ source, plain = false }: { source: RuleSource; plain?: boolean }) {
  const Icon = SOURCE_ICON[source];
  return (
    <span
      title={SOURCE_TITLE[source]}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 font-mono text-[11px] whitespace-nowrap text-muted-foreground",
        !plain && "h-5 rounded border border-border px-1.5",
      )}
    >
      <Icon className="size-3" aria-hidden="true" />
      {source}
    </span>
  );
}

/** The path glob a rule is scoped to, or `Repo-wide`. */
export function PathGlobChip({
  glob,
  className,
  plain = false,
}: {
  glob?: string | undefined;
  className?: string;
  plain?: boolean;
}) {
  return (
    <span
      className={cn(
        "inline-flex max-w-full min-w-0 shrink items-center gap-1 font-mono text-[11px]",
        glob ? "text-foreground" : "text-muted-foreground",
        !plain && "h-5 rounded border px-1.5",
        !plain && (glob ? "border-border bg-muted/50" : "border-dashed border-border"),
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
  return <InlineCode text={text} />;
}
