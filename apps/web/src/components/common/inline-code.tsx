import { Fragment } from "react";
import { cn } from "@/lib/utils";

/**
 * Plain text that may carry Markdown code spans (`` `like this` ``), as LLM-written titles and summaries do.
 * Renders the spans as compact code chips and leaves everything else as text: no full Markdown parser for a
 * one-line label, and nothing in the string is ever treated as HTML.
 */
export function InlineCode({ text, className }: { text: string; className?: string }) {
  const parts = text.split(/(`[^`\n]+`)/g);
  return (
    <>
      {parts.map((part, index) =>
        part.length > 2 && part.startsWith("`") && part.endsWith("`") ? (
          <code
            // oxlint-disable-next-line react/no-array-index-key -- static split of an immutable string
            key={index}
            className={cn(
              "rounded-[4px] border border-border/70 bg-muted/60 px-[0.3em] py-px font-mono text-[0.9em]",
              className,
            )}
          >
            {part.slice(1, -1)}
          </code>
        ) : (
          // oxlint-disable-next-line react/no-array-index-key -- static split of an immutable string
          <Fragment key={index}>{part}</Fragment>
        ),
      )}
    </>
  );
}
