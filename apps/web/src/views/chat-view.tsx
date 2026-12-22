import { AtSign, ExternalLink, MessagesSquare, Sparkles } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useDefaultLayout } from "react-resizable-panels";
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
import { useMediaQuery } from "@/components/chat/use-media-query";
import { ListSearch } from "@/components/common/list-search";
import { ShellToolbar } from "@/components/layout/shell-toolbar";
import { githubPullUrl } from "@/components/reviews/format";
import { ReviewStatusGlyph } from "@/components/reviews/review-badges";
import { useNow } from "@/components/reviews/use-now";
import { Button } from "@/components/ui/button";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { useListSearch } from "@/lib/list-search";
import { cn } from "@/lib/utils";
import { isStreaming, targetKey, useChatData, type ChatTarget, type ChatThread } from "@/lib/use-chat-data";
import { useReviewsData } from "@/lib/use-reviews-data";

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
  const desktop = useMediaQuery("(min-width: 768px)");
  const [threadsOpen, setThreadsOpen] = useState(false);
  const layout = useDefaultLayout({ id: "prunae-chat-layout", panelIds: ["threads", "conversation"] });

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

  const search = useListSearch(data.threads, (t) => `${t.repoFullName}#${t.prNumber} ${t.prTitle}`);

  const threadsColumn = (inSheet: boolean) => (
    <div className="flex h-full min-h-0 flex-col dark:bg-sidebar">
      <div className={cn("flex h-10 shrink-0 items-center gap-2 px-4", inSheet && "pr-12")}>
        <h2 className="text-[12px] font-medium text-muted-foreground">Conversations</h2>
        <span className="ml-auto font-mono text-[11px] text-muted-foreground tabular-nums">{data.threads.length}</span>
      </div>
      {search.searchable ? (
        <ListSearch
          label="Search conversations"
          value={search.query}
          onChange={search.setQuery}
          className="mx-2 mb-1 shrink-0"
        />
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <ThreadList
          threads={search.visible}
          emptyLabel={search.searching ? "No conversations match this search." : "No conversations yet."}
          activeId={thread?.id ?? null}
          onSelect={(t) => {
            select(targetKey(t));
            setThreadsOpen(false);
          }}
          now={now}
        />
      </div>
    </div>
  );

  const conversation = (
    <section aria-label="Conversation" className="flex h-full min-w-0 flex-col">
      {data.error ? (
        <p
          role="alert"
          className="mx-auto mt-4 w-full max-w-3xl rounded-lg border border-border bg-muted/40 px-3 py-2 text-[12.5px] text-muted-foreground"
        >
          @prunae chat is unavailable: {data.error}
        </p>
      ) : null}
      <Conversation className="min-h-0">
        <ConversationContent className="mx-auto w-full max-w-3xl gap-6 px-4 py-6 sm:px-6">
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

      <footer className="mx-auto w-full max-w-3xl shrink-0 space-y-2 px-4 pt-1 pb-4 sm:px-6">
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
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <h1 className="sr-only">Ask @prunae</h1>
      <ShellToolbar>
        {desktop ? null : (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Show conversations"
            className="pressable size-8 shrink-0 text-muted-foreground"
            onClick={() => setThreadsOpen(true)}
          >
            <MessagesSquare />
          </Button>
        )}
        <PrSelector
          targets={targets}
          value={target}
          onChange={(t) => select(targetKey(t))}
          className="max-w-[32rem] flex-1"
        />
        {review ? <ReviewStatusGlyph review={review} className="max-sm:hidden" /> : null}
        {target ? (
          <a
            href={githubPullUrl(target)}
            target="_blank"
            rel="noreferrer"
            aria-label="Open pull request on GitHub"
            title="Open on GitHub"
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground max-sm:hidden outline-none transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <ExternalLink className="size-3.5" aria-hidden="true" />
          </a>
        ) : null}
      </ShellToolbar>

      {desktop ? (
        <ResizablePanelGroup
          id="prunae-chat-layout"
          className="min-h-0 flex-1"
          {...(layout.defaultLayout ? { defaultLayout: layout.defaultLayout } : {})}
          onLayoutChanged={layout.onLayoutChanged}
        >
          <ResizablePanel
            id="threads"
            defaultSize={280}
            minSize={200}
            maxSize={440}
            groupResizeBehavior="preserve-pixel-size"
          >
            <aside aria-label="Chat threads" className="h-full">
              {threadsColumn(false)}
            </aside>
          </ResizablePanel>
          <ResizableHandle />
          <ResizablePanel id="conversation" minSize="40">
            {conversation}
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : (
        <>
          <div className="min-h-0 flex-1">{conversation}</div>
          <Sheet open={threadsOpen} onOpenChange={setThreadsOpen}>
            <SheetContent side="left" className="w-[min(20rem,86vw)] gap-0 p-0">
              <SheetTitle className="sr-only">Conversations</SheetTitle>
              <SheetDescription className="sr-only">Your @prunae conversations, most recent first</SheetDescription>
              <aside aria-label="Chat threads" className="h-full pt-2">
                {threadsColumn(true)}
              </aside>
            </SheetContent>
          </Sheet>
        </>
      )}
    </div>
  );
}
