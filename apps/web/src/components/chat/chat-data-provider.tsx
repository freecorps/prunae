import { useMutation, useQueryState } from "@freecorps/ember-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSession } from "@/lib/session";
import {
  CHAT_REFS,
  ChatDataContext,
  targetKey,
  toChatThread,
  type ChatDataValue,
  type ChatMessage,
  type ChatTarget,
  type ChatThread,
  type SendOutcome,
} from "@/lib/use-chat-data";
import { useReviewsData } from "@/lib/use-reviews-data";
import { chunkText, createPreviewThreads, scriptAnswer, type ScriptedAnswer } from "./preview-chat";

/** One streamed chunk per tick in the preview (reasoning first, then the answer). */
export const PREVIEW_STREAM_MS = 32;

/**
 * Picks the data source for the `@prunae` playground: live Ember subscriptions on the active org's shard when a
 * live session has a client, the preview workspace's scripted agent otherwise. Mounted inside the lazily loaded
 * view, so none of this reaches the entry chunk.
 */
export function ChatDataProvider({ children }: { children: ReactNode }) {
  const { session, client, activeOrg } = useSession();
  if (session?.mode === "live") {
    if (client && activeOrg) {
      return (
        <LiveChatData key={activeOrg.shard} shard={activeOrg.shard}>
          {children}
        </LiveChatData>
      );
    }
    return <UnavailableChatData>{children}</UnavailableChatData>;
  }
  return <PreviewChatData key={activeOrg?.id ?? "preview"}>{children}</PreviewChatData>;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return fallback;
}

/* -------------------------------------------------------------------------------------------------------------------
 * Live
 * ----------------------------------------------------------------------------------------------------------------- */

function LiveChatData({ shard, children }: { shard: string; children: ReactNode }) {
  const threadsState = useQueryState(CHAT_REFS.listThreads, {}, { shard });
  const sendMessage = useMutation(CHAT_REFS.sendMessage, { shard });

  const threads = useMemo(
    () =>
      threadsState.status === "success"
        ? threadsState.data.map(toChatThread).sort((a, b) => b.updatedAt - a.updatedAt)
        : [],
    [threadsState],
  );

  const value = useMemo<ChatDataValue>(
    () => ({
      mode: "live",
      loading: threadsState.status === "loading",
      error: threadsState.status === "error" ? errorMessage(threadsState.error, "Could not load chat threads.") : null,
      threads,
      send: async (target, text, threadId): Promise<SendOutcome> => {
        const result = await sendMessage.safe({
          ...(threadId ? { threadId } : {}),
          repoFullName: target.repoFullName,
          prNumber: target.prNumber,
          ...(target.reviewId ? { reviewId: target.reviewId } : {}),
          text,
        });
        return result.ok
          ? { ok: true, threadId: result.value.threadId }
          : { ok: false, error: errorMessage(result.error, "@prunae did not accept the message.") };
      },
    }),
    [threadsState, threads, sendMessage],
  );

  return <ChatDataContext.Provider value={value}>{children}</ChatDataContext.Provider>;
}

function UnavailableChatData({ children }: { children: ReactNode }) {
  const value = useMemo<ChatDataValue>(
    () => ({
      mode: "live",
      loading: false,
      error: null,
      threads: [],
      send: async () => ({ ok: false, error: "The Prunae API is not connected." }),
    }),
    [],
  );
  return <ChatDataContext.Provider value={value}>{children}</ChatDataContext.Provider>;
}

/* -------------------------------------------------------------------------------------------------------------------
 * Preview
 * ----------------------------------------------------------------------------------------------------------------- */

interface StreamJob {
  threadId: string;
  messageId: string;
  answer: ScriptedAnswer;
  reasoning: string[];
  text: string[];
  step: number;
  startedAt: number;
}

function PreviewChatData({ children }: { children: ReactNode }) {
  const { detailFor } = useReviewsData();
  const [threads, setThreads] = useState<ChatThread[]>(() => createPreviewThreads(Date.now()));
  const jobs = useRef(new Map<string, StreamJob>());
  const [streaming, setStreaming] = useState(false);
  const counter = useRef(0);

  const patchMessage = useCallback((threadId: string, messageId: string, patch: (m: ChatMessage) => ChatMessage) => {
    setThreads((prev) =>
      prev.map((thread) =>
        thread.id === threadId
          ? {
              ...thread,
              updatedAt: Date.now(),
              messages: thread.messages.map((m) => (m.id === messageId ? patch(m) : m)),
            }
          : thread,
      ),
    );
  }, []);

  // One interval streams every in-flight answer: reasoning chunks, then citations and answer chunks, then code.
  useEffect(() => {
    if (!streaming) return;
    const timer = window.setInterval(() => {
      for (const job of jobs.current.values()) {
        const step = job.step++;
        const r = job.reasoning.length;
        if (step < r) {
          const reasoning = job.reasoning.slice(0, step + 1).join("");
          patchMessage(job.threadId, job.messageId, (m) => ({ ...m, reasoning }));
          continue;
        }
        const t = step - r;
        if (t < job.text.length) {
          const text = job.text.slice(0, t + 1).join("");
          const reasoningMs = Date.now() - job.startedAt;
          patchMessage(job.threadId, job.messageId, (m) => ({
            ...m,
            text,
            ...(t === 0 ? { reasoningMs, citations: job.answer.citations } : {}),
          }));
          continue;
        }
        patchMessage(job.threadId, job.messageId, (m) => ({
          ...m,
          status: "done",
          ...(job.answer.code ? { code: job.answer.code } : {}),
        }));
        jobs.current.delete(job.threadId);
      }
      if (jobs.current.size === 0) setStreaming(false);
    }, PREVIEW_STREAM_MS);
    return () => window.clearInterval(timer);
  }, [streaming, patchMessage]);

  const value = useMemo<ChatDataValue>(
    () => ({
      mode: "preview",
      loading: false,
      error: null,
      threads: [...threads].sort((a, b) => b.updatedAt - a.updatedAt),
      send: async (target: ChatTarget, text: string, threadId?: string): Promise<SendOutcome> => {
        const existing = threadId
          ? threads.find((t) => t.id === threadId)
          : threads.find((t) => targetKey(t) === targetKey(target));
        if (existing && jobs.current.has(existing.id)) {
          return { ok: false, error: "@prunae is still answering. Stop it or wait for it to finish." };
        }
        const now = Date.now();
        const n = ++counter.current;
        const id = existing?.id ?? `thread_${now.toString(36)}_${n}`;
        const userMessage: ChatMessage = { id: `m_${now}_${n}_u`, role: "user", text, createdAt: now, status: "done" };
        const reply: ChatMessage = {
          id: `m_${now}_${n}_a`,
          role: "assistant",
          text: "",
          reasoning: "",
          createdAt: now,
          status: "streaming",
        };
        const findings = target.reviewId ? (detailFor(target.reviewId)?.findings ?? []) : [];
        const answer = scriptAnswer(text, target, findings);
        jobs.current.set(id, {
          threadId: id,
          messageId: reply.id,
          answer,
          reasoning: chunkText(answer.reasoning, 4),
          text: chunkText(answer.text, 3),
          step: 0,
          startedAt: now,
        });
        setThreads((prev) =>
          existing
            ? prev.map((t) =>
                t.id === id ? { ...t, updatedAt: now, messages: [...t.messages, userMessage, reply] } : t,
              )
            : [
                {
                  id,
                  repoFullName: target.repoFullName,
                  prNumber: target.prNumber,
                  prTitle: target.prTitle,
                  ...(target.reviewId ? { reviewId: target.reviewId } : {}),
                  updatedAt: now,
                  messages: [userMessage, reply],
                },
                ...prev,
              ],
        );
        setStreaming(true);
        return { ok: true, threadId: id };
      },
      stop: (threadId: string) => {
        const job = jobs.current.get(threadId);
        if (!job) return;
        jobs.current.delete(threadId);
        patchMessage(threadId, job.messageId, (m) => ({ ...m, status: "error", error: "Stopped." }));
      },
    }),
    [threads, detailFor, patchMessage],
  );

  return <ChatDataContext.Provider value={value}>{children}</ChatDataContext.Provider>;
}
