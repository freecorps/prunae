import { GitPullRequest } from "lucide-react";
import { InlineCode } from "@/components/common/inline-code";
import { SearchableSelect } from "@/components/common/searchable-select";
import { targetKey, type ChatTarget } from "@/lib/use-chat-data";
import { cn } from "@/lib/utils";

export interface PrSelectorProps {
  targets: readonly ChatTarget[];
  value: ChatTarget | null;
  onChange: (target: ChatTarget) => void;
  className?: string;
}

function shortRepo(target: ChatTarget): string {
  return `${target.repoFullName.split("/")[1] ?? target.repoFullName}#${target.prNumber}`;
}

/**
 * Which pull request (and its latest review) the next message is about. The trigger keeps `repo#number` whole and
 * truncates the title at its end, never its start.
 */
export function PrSelector({ targets, value, onChange, className }: PrSelectorProps) {
  const byKey = new Map(targets.map((t) => [targetKey(t), t]));
  return (
    <SearchableSelect
      value={value ? targetKey(value) : undefined}
      onValueChange={(key) => {
        const target = byKey.get(key);
        if (target) onChange(target);
      }}
      options={targets.map((target) => ({
        value: targetKey(target),
        label: `${target.repoFullName}#${target.prNumber} ${target.prTitle}`,
        className: "text-[12.5px]",
        content: (
          <>
            <span className="shrink-0 font-mono text-[11.5px] text-muted-foreground">{shortRepo(target)}</span>
            <span className="min-w-0 truncate">{target.prTitle}</span>
          </>
        ),
      }))}
      searchLabel="Search pull requests…"
      emptyText="No pull requests match."
      placeholder="Pick a pull request"
      icon={<GitPullRequest className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
      size="sm"
      className={cn(
        "h-8 w-full min-w-0 justify-start gap-2 overflow-hidden text-left text-[12.5px] shadow-none *:data-[slot=select-value]:line-clamp-none *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:flex-1",
        className,
      )}
      contentClassName="w-[min(36rem,92vw)]"
      aria-label="Pull request"
    >
      {value ? (
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0 font-mono text-[11.5px] text-muted-foreground">{shortRepo(value)}</span>
          <span className="min-w-0 truncate">
            <InlineCode text={value.prTitle} />
          </span>
        </span>
      ) : null}
    </SearchableSelect>
  );
}
