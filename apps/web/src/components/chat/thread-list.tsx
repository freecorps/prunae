import { useRef, type KeyboardEvent } from "react";
import { InlineCode } from "@/components/common/inline-code";
import { formatAgo } from "@/components/reviews/format";
import { LiveDot } from "@/components/reviews/review-badges";
import { isStreaming, type ChatThread } from "@/lib/use-chat-data";
import { cn } from "@/lib/utils";

function excerpt(thread: ChatThread): string {
  const last = [...thread.messages].reverse().find((m) => m.text.trim() !== "");
  if (!last) return "No messages yet";
  // Strip Markdown emphasis and headings but keep code spans: they render as code chips.
  const stripped = last.text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*#>_]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  // An unpaired backtick (e.g. a span cut off mid-stream) would print literally, so drop them all in that case.
  const text = (stripped.match(/`/g)?.length ?? 0) % 2 === 0 ? stripped : stripped.replace(/`/g, "");
  return `${last.role === "user" ? "You: " : ""}${text}`;
}

export interface ThreadListProps {
  threads: readonly ChatThread[];
  activeId: string | null;
  emptyLabel: string;
  onSelect: (thread: ChatThread) => void;
  now: number;
}

/** Conversations, most recently active first. ↑/↓ move between them instantly. */
export function ThreadList({ threads, activeId, emptyLabel, onSelect, now }: ThreadListProps) {
  const listRef = useRef<HTMLUListElement>(null);

  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("button[data-thread]") ?? []);
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (index === -1) return;
    event.preventDefault();
    const next = items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length];
    next?.focus();
    const thread = threads.find((t) => t.id === next?.dataset.thread);
    if (thread) onSelect(thread);
  };

  if (threads.length === 0) {
    return <p className="px-3 py-6 text-center text-[12px] text-muted-foreground">{emptyLabel}</p>;
  }

  // One tab stop: the active thread or, while a search hides it, the first one.
  const tabStopId = threads.some((t) => t.id === activeId) ? activeId : threads[0]?.id;

  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- roving focus for the thread list
    <ul
      ref={listRef}
      aria-label="Conversations"
      className="m-0 flex list-none flex-col gap-0.5 p-2"
      onKeyDown={onKeyDown}
    >
      {threads.map((thread) => {
        const active = thread.id === activeId;
        const live = isStreaming(thread);
        return (
          <li key={thread.id}>
            <button
              type="button"
              data-thread={thread.id}
              aria-current={active ? "true" : undefined}
              tabIndex={thread.id === tabStopId ? 0 : -1}
              onClick={() => onSelect(thread)}
              className={cn(
                "pressable flex w-full flex-col gap-0.5 rounded-md px-2.5 py-2 text-left outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring/50",
                active ? "bg-accent" : "hover:bg-accent/50",
              )}
            >
              <span className="flex w-full items-center gap-1.5">
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                  {thread.repoFullName.split("/")[1]}#{thread.prNumber}
                </span>
                {live ? <LiveDot pulse /> : null}
                <span className="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                  {formatAgo(thread.updatedAt, now)}
                </span>
              </span>
              <span className="w-full truncate text-[13px]">
                <InlineCode text={thread.prTitle} />
              </span>
              <span className="w-full truncate text-[12px] text-muted-foreground">
                <InlineCode text={excerpt(thread)} />
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
