import { toast } from "sonner";
import { CodeBlock, CodeBlockCopyButton } from "@/components/ai-elements/code-block";
import type { ChatCode } from "@/lib/use-chat-data";

/**
 * AI Elements' Shiki-backed `CodeBlock` for code the agent proposes. Default export so the chat view can load it
 * with `React.lazy`: the highlighter only arrives once an answer carries code.
 */
export default function ChatCodeBlock({ code }: { code: ChatCode }) {
  return (
    <figure className="m-0 overflow-hidden rounded-lg border border-border">
      {code.path ? (
        <figcaption className="border-b border-border bg-muted/40 px-3 py-1.5 font-mono text-[11px] text-muted-foreground">
          {code.path}
        </figcaption>
      ) : null}
      <CodeBlock code={code.code} language={code.language} className="rounded-none border-0 text-[12px]">
        <CodeBlockCopyButton
          aria-label="Copy code"
          className="size-6"
          onCopy={() => toast.success("Copied to clipboard")}
        />
      </CodeBlock>
    </figure>
  );
}
