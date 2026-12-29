import { CodeBlock, CodeBlockCopyButton } from "@/components/ai-elements/code-block";
import type { CodeSnippet } from "./types";

export interface HighlightedCodeProps {
  code: string;
  language: NonNullable<CodeSnippet["language"]>;
  /** Adds AI Elements' copy button (committable suggestions). */
  onCopy?: () => void;
}

/**
 * AI Elements' Shiki-backed `CodeBlock`, loaded on demand (`React.lazy`) so the highlighter stays out of the entry
 * chunk until a finding is expanded.
 */
export default function HighlightedCode({ code, language, onCopy }: HighlightedCodeProps) {
  return (
    <CodeBlock
      code={code}
      language={language}
      className="rounded-none border-0 text-[12px] [&_code]:text-[12px]! [&_pre]:p-3! [&_pre]:text-[12px]! [&_pre]:leading-relaxed"
    >
      {onCopy ? <CodeBlockCopyButton aria-label="Copy suggestion" className="size-6" onCopy={onCopy} /> : null}
    </CodeBlock>
  );
}
