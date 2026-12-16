import { ChevronDown, Copy, FileCode2, GitCompareArrows, Search } from "lucide-react";
import { lazy, memo, Suspense, useState } from "react";
import { toast } from "sonner";
import {
  Message,
  MessageAction,
  MessageActions,
  MessageContent,
  MessageResponse,
} from "@/components/ai-elements/message";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "@/components/ai-elements/reasoning";
import { Source, Sources, SourcesContent, SourcesTrigger } from "@/components/ai-elements/sources";
import { LiveLabel } from "@/components/reviews/review-badges";
import { TOOL_LABEL, type ChatCitation, type ChatMessage as ChatMessageRow, type ChatTool } from "@/lib/use-chat-data";
import { cn } from "@/lib/utils";

const ChatCodeBlock = lazy(() => import("./chat-code"));

const TOOL_ICON: Record<ChatTool, typeof Search> = {
  read_file: FileCode2,
  search_repo: Search,
  get_pr_diff: GitCompareArrows,
};

function thinkingMessage(isStreaming: boolean, duration?: number) {
  if (isStreaming || duration === 0) {
    // AI Elements' Shimmer, held still under reduced motion.
    return <LiveLabel className="text-[12.5px]">Thinking…</LiveLabel>;
  }
  return (
    <span className="text-[12.5px]">
      {duration === undefined ? "Thought for a few seconds" : `Thought for ${duration}s`}
    </span>
  );
}

/**
 * One turn of the conversation, built from AI Elements: the user's prompt in a bubble; the agent's reasoning
 * (open while it thinks, folded once it answers), the streamed Markdown answer, the lookups it cited and any code.
 */
export const ChatMessage = memo(function ChatMessage({ message }: { message: ChatMessageRow }) {
  if (message.role === "user") {
    return (
      <Message from="user" aria-label="You">
        <MessageContent className="text-[13px] leading-relaxed whitespace-pre-wrap">{message.text}</MessageContent>
      </Message>
    );
  }

  return <AssistantMessage message={message} />;
});

function AssistantMessage({ message }: { message: ChatMessageRow }) {
  const streaming = message.status === "streaming";
  // Reasoning opens only for an answer watched live, and keeps that choice when the answer finishes (so it can fold
  // itself away once); answers from history stay folded.
  const [watchedLive] = useState(streaming);
  const thinking = streaming && message.text === "";
  const citations = message.citations ?? [];
  const duration = message.reasoningMs !== undefined ? Math.max(1, Math.round(message.reasoningMs / 1000)) : undefined;

  return (
    <Message from="assistant" aria-label="@prunae" aria-busy={streaming || undefined} data-status={message.status}>
      <MessageContent className="w-full text-[13px] leading-relaxed">
        {message.reasoning !== undefined ? (
          <Reasoning
            isStreaming={thinking}
            defaultOpen={watchedLive}
            {...(duration !== undefined ? { duration } : {})}
            className="mb-1"
          >
            <ReasoningTrigger
              className="w-fit text-[12.5px]"
              getThinkingMessage={(isStreaming, d) => thinkingMessage(isStreaming, d)}
            />
            <ReasoningContent className="mt-2 border-l border-border pl-3 text-[12.5px] leading-relaxed">
              {message.reasoning || " "}
            </ReasoningContent>
          </Reasoning>
        ) : null}

        {citations.length > 0 ? <Citations citations={citations} /> : null}

        {message.text ? (
          <MessageResponse className="text-[13px] leading-relaxed">{message.text}</MessageResponse>
        ) : null}

        {message.code && !streaming ? (
          <Suspense fallback={<div className="h-24 rounded-lg border border-border bg-muted/30" />}>
            <ChatCodeBlock code={message.code} />
          </Suspense>
        ) : null}

        {message.status === "error" ? (
          <p className="text-[12px] text-muted-foreground">{message.error ?? "@prunae could not answer."}</p>
        ) : null}
      </MessageContent>

      {message.status === "done" && message.text ? (
        <MessageActions className="-ml-1.5">
          <MessageAction
            tooltip="Copy answer"
            className="size-7 text-muted-foreground"
            onClick={() => {
              void navigator.clipboard?.writeText(message.text);
              toast.success("Answer copied");
            }}
          >
            <Copy className="size-3.5" />
          </MessageAction>
        </MessageActions>
      ) : null}
    </Message>
  );
}

function Citations({ citations }: { citations: readonly ChatCitation[] }) {
  return (
    <Sources className="mb-1 text-foreground">
      <SourcesTrigger
        count={citations.length}
        className="group/sources w-fit rounded text-[12px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <span>
          {citations.length} {citations.length === 1 ? "lookup" : "lookups"} cited
        </span>
        <ChevronDown
          className="size-3.5 transition-transform duration-150 group-data-[state=open]/sources:rotate-180"
          aria-hidden="true"
        />
      </SourcesTrigger>
      <SourcesContent className="mt-2 w-full gap-1">
        {citations.map((citation) => {
          const Icon = TOOL_ICON[citation.tool];
          return (
            <Source
              key={citation.id}
              {...(citation.href ? { href: citation.href } : {})}
              title={citation.label}
              className={cn(
                "flex min-w-0 items-center gap-2 rounded-md border border-border bg-background px-2 py-1.5 text-[12px] outline-none",
                citation.href &&
                  "transition-colors duration-150 hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/50",
              )}
            >
              <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="shrink-0 font-mono text-[10.5px] text-ember">{TOOL_LABEL[citation.tool]}</span>
              <span className="min-w-0 truncate font-mono text-[11.5px]">{citation.label}</span>
              {citation.detail ? (
                <span className="ml-auto hidden min-w-0 truncate text-[11.5px] text-muted-foreground sm:block">
                  {citation.detail}
                </span>
              ) : null}
            </Source>
          );
        })}
      </SourcesContent>
    </Sources>
  );
}
