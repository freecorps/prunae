import { AtSign, ExternalLink, Sparkles } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { Suggestion, Suggestions } from "@/components/ai-elements/suggestion";
import { ChatDataProvider } from "@/components/chat/chat-data-provider";
import { ChatMessage } from "@/components/chat/chat-message";
import { Composer } from "@/components/chat/composer";
import { PrSelector } from "@/components/chat/pr-selector";
import { ThreadList } from "@/components/chat/thread-list";
import { githubPullUrl } from "@/components/reviews/format";
import { ReviewStateBadge } from "@/components/reviews/review-badges";
import { useNow } from "@/components/reviews/use-now";
import { isStreaming, targetKey, useChatData, type ChatTarget, type ChatThread } from "@/lib/use-chat-data";
import { useReviewsData } from "@/lib/use-reviews-data";
import { ViewHeader } from "./placeholder-view";

const CHAT_SUGGESTIONS = [
  "Is this safe to merge?",
  "Suggest a fix for the top finding",
  "What tests should I add?",
  "Walk me through this PR",
] as const;

/**
 * `@prunae` playground: pick a pull request, ask what you would ask in the PR thread, and watch the agent reason,
 * look things up (cited) and answer, streamed. Built on AI Elements; lazily loaded with its data provider.
 */
export function ChatView() {
  return (
    <ChatDataProvider>
      <ChatPlayground />
    </ChatDataProvider>
  );
}

function threadTarget(thread: ChatThread): ChatTarget {
  return {
    repoFullName: thread.repoFullName,
    prNumber: thread.prNumber,
    prTitle: thread.prTitle,
    ...(thread.reviewId ? { reviewId: thread.reviewId } : {}),
  };
}

function ChatPlayground() {
  const data = useChatData();
  const { reviews } = useReviewsData();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const now = useNow(true, 30_000);

  // Every PR with a review (latest review per PR) plus PRs that only have a conversation.
  const targets = useMemo(() => {
    const byKey = new Map<string, ChatTarget>();
    for (const review of reviews) {
      const target: ChatTarget = {
        repoFullName: review.repoFullName,
        prNumber: review.prNumber,
        prTitle: review.prTitle,
        reviewId: review.id,
      };
      if (!byKey.has(targetKey(target))) byKey.set(targetKey(target), target);
    }
    for (const thread of data.threads) {
      if (!byKey.has(targetKey(thread))) byKey.set(targetKey(thread), threadTarget(thread));
    }
    return [...byKey.values()];
  }, [reviews, data.threads]);

  const fallbackKey = data.threads[0] ? targetKey(data.threads[0]) : targets[0] ? targetKey(targets[0]) : null;
  const activeKey = selectedKey ?? fallbackKey;
  const target = targets.find((t) => targetKey(t) === activeKey) ?? null;
  const thread = data.threads.find((t) => targetKey(t) === activeKey) ?? null;
  const review = target?.reviewId ? reviews.find((r) => r.id === target.reviewId) : undefined;
  const streaming = isStreaming(thread);

  const send = async (text: string): Promise<boolean> => {
    if (!target) return false;
    const result = await data.send(target, text, thread?.id);
    if (!result.ok) {
      toast.error("@prunae couldn't take that", { description: result.error });
      return false;
    }
    return true;
  };

  const select = (key: string) => {
    setSelectedKey(key);
    composerRef.current?.focus();
  };

  return (
    <div className="space-y-5">
      <div className="flex items-end justify-between gap-4">
        <ViewHeader
          title="Ask @prunae"
          description="Chat about any reviewed pull request. Answers cite the files, searches and diffs they read."
        />
        {data.mode === "live" ? (
          <span
            title="Data source"
            className="mb-0.5 inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border px-2 py-1 font-mono text-[10.5px] tracking-wide text-muted-foreground uppercase"
          >
            <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />
            Live
          </span>
        ) : null}
      </div>

      {data.error ? (
        <p
          role="alert"
          className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-[12.5px] text-muted-foreground"
        >
          @prunae chat is unavailable: {data.error}
        </p>
      ) : null}

      <div className="flex h-[calc(100svh-13rem)] min-h-[480px] overflow-hidden rounded-xl border border-border bg-card">
        <aside aria-label="Chat threads" className="hidden w-64 shrink-0 flex-col border-r border-border md:flex">
          <div className="border-b border-border p-2">
            <PrSelector targets={targets} value={target} onChange={(t) => select(targetKey(t))} />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <ThreadList
              threads={data.threads}
              activeId={thread?.id ?? null}
              onSelect={(t) => select(targetKey(t))}
              now={now}
            />
          </div>
        </aside>

        <section aria-label="Conversation" className="flex min-w-0 flex-1 flex-col">
          <header className="flex h-12 shrink-0 items-center gap-2.5 border-b border-border px-4">
            <div className="md:hidden">
              <PrSelector targets={targets} value={target} onChange={(t) => select(targetKey(t))} />
            </div>
            {target ? (
              <>
                <span className="hidden shrink-0 font-mono text-[11.5px] text-muted-foreground md:inline">
                  {target.repoFullName}#{target.prNumber}
                </span>
                <h2 className="hidden min-w-0 truncate text-[13px] font-medium md:block">{target.prTitle}</h2>
                {review ? <ReviewStateBadge review={review} className="hidden lg:inline-flex" /> : null}
                <a
                  href={githubPullUrl(target)}
                  target="_blank"
                  rel="noreferrer"
                  className="ml-auto inline-flex shrink-0 items-center gap-1 rounded text-[12px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  GitHub
                  <ExternalLink className="size-3" aria-hidden="true" />
                </a>
              </>
            ) : null}
          </header>

          <Conversation className="min-h-0">
            <ConversationContent className="mx-auto w-full max-w-3xl gap-6 px-5 py-5">
              {thread && thread.messages.length > 0 ? (
                thread.messages.map((message) => <ChatMessage key={message.id} message={message} />)
              ) : (
                <ConversationEmptyState className="py-16">
                  <span className="inline-flex size-10 items-center justify-center rounded-lg border border-border bg-background text-ember">
                    <AtSign className="size-4.5" aria-hidden="true" />
                  </span>
                  <div className="space-y-1">
                    <h3 className="text-[13px] font-medium">
                      {target ? `Ask about #${target.prNumber}` : "Pick a pull request"}
                    </h3>
                    <p className="max-w-sm text-[12.5px] text-muted-foreground">
                      {target
                        ? "@prunae reads the diff and the repository, and cites every lookup."
                        : "Conversations are scoped to one pull request and its latest review."}
                    </p>
                  </div>
                </ConversationEmptyState>
              )}
            </ConversationContent>
            <ConversationScrollButton aria-label="Scroll to latest" className="size-7" />
          </Conversation>

          <footer className="mx-auto w-full max-w-3xl shrink-0 space-y-2 px-5 pt-1 pb-4">
            {target && !streaming ? (
              <Suggestions aria-label="Suggested questions">
                <Sparkles className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                {CHAT_SUGGESTIONS.map((suggestion) => (
                  <Suggestion
                    key={suggestion}
                    suggestion={suggestion}
                    onClick={(text) => void send(text)}
                    className="pressable h-7 px-3 text-[12px] font-normal"
                  />
                ))}
              </Suggestions>
            ) : null}
            <Composer
              key={activeKey ?? "none"}
              ref={composerRef}
              placeholder={target ? `Ask @prunae about #${target.prNumber}…` : "Pick a pull request first"}
              busy={streaming}
              disabled={!target}
              onSubmit={send}
              {...(data.stop && thread ? { onStop: () => data.stop?.(thread.id) } : {})}
            />
          </footer>
        </section>
      </div>
    </div>
  );
}
