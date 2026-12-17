import { GitPullRequest } from "lucide-react";
import { InlineCode } from "@/components/common/inline-code";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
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
    <Select
      {...(value ? { value: targetKey(value) } : {})}
      onValueChange={(key) => {
        const target = byKey.get(key);
        if (target) onChange(target);
      }}
    >
      <SelectTrigger
        aria-label="Pull request"
        size="sm"
        className={cn(
          "h-8 w-full min-w-0 justify-start gap-2 overflow-hidden text-left text-[12.5px] shadow-none *:data-[slot=select-value]:line-clamp-none *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:flex-1",
          className,
        )}
      >
        <GitPullRequest className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <SelectValue placeholder="Pick a pull request">
          {value ? (
            <span className="flex min-w-0 items-baseline gap-2">
              <span className="shrink-0 font-mono text-[11.5px] text-muted-foreground">{shortRepo(value)}</span>
              <span className="min-w-0 truncate">
                <InlineCode text={value.prTitle} />
              </span>
            </span>
          ) : null}
        </SelectValue>
      </SelectTrigger>
      <SelectContent className="max-w-[min(36rem,92vw)]">
        {targets.map((target) => (
          <SelectItem key={targetKey(target)} value={targetKey(target)} className="text-[12.5px]">
            <span className="shrink-0 font-mono text-[11.5px] text-muted-foreground">{shortRepo(target)}</span>
            <span className="min-w-0 truncate">{target.prTitle}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
