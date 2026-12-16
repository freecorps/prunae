import { GitPullRequest } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { targetKey, type ChatTarget } from "@/lib/use-chat-data";

export interface PrSelectorProps {
  targets: readonly ChatTarget[];
  value: ChatTarget | null;
  onChange: (target: ChatTarget) => void;
}

/** Which pull request (and its latest review) the next message is about. */
export function PrSelector({ targets, value, onChange }: PrSelectorProps) {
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
        className="h-8 w-full min-w-0 gap-2 text-left text-[12.5px] [&>span]:min-w-0 [&>span]:truncate"
      >
        <GitPullRequest className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <SelectValue placeholder="Pick a pull request" />
      </SelectTrigger>
      <SelectContent className="max-w-[min(32rem,90vw)]">
        {targets.map((target) => (
          <SelectItem key={targetKey(target)} value={targetKey(target)} className="text-[12.5px]">
            <span className="font-mono text-[11.5px] text-muted-foreground">
              {target.repoFullName.split("/")[1]}#{target.prNumber}
            </span>
            <span className="truncate">{target.prTitle}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
