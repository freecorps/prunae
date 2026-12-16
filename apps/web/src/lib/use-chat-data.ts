import { makeFunctionReference } from "@freecorps/ember-client";
import { createContext, useContext } from "react";

/* -------------------------------------------------------------------------------------------------------------------
 * `@prunae` chat (`chat:*`, per-org shard)
 *
 * A thread is a conversation about one pull request (optionally pinned to one of its reviews). The agent answers
 * with deterministic repository lookups (`read_file`, `search_repo`, `get_pr_diff`) and cites what it read. Live
 * answers stream through the subscription: the agent writes its partial text into the message row and every
 * snapshot carries the next chunk, so there is no separate streaming transport to manage.
 * ----------------------------------------------------------------------------------------------------------------- */

export type ChatRole = "user" | "assistant";
export type ChatMessageStatus = "streaming" | "done" | "error";
export type ChatTool = "read_file" | "search_repo" | "get_pr_diff";

/** Something the agent read to answer: a file range, a search, the PR diff or a finding. */
export interface ChatCitation {
  id: string;
  tool: ChatTool;
  /** `src/journal.ts:40–72`, `"evictionFence"`, `diff · 3 files`. */
  label: string;
  /** What the lookup returned, in a line. */
  detail?: string;
  /** GitHub blob/diff URL, when known. */
  href?: string;
}

export type ChatCodeLanguage = "typescript" | "tsx" | "diff" | "json" | "sql";

export interface ChatCode {
  language: ChatCodeLanguage;
  code: string;
  /** The file it belongs to (`packages/workflows/src/journal.ts`). */
  path?: string;
}

export interface ChatMessage {
  id: string;
  role: ChatRole;
  /** Markdown. Partial while `status` is `streaming`. */
  text: string;
  createdAt: number;
  status: ChatMessageStatus;
  /** The agent's visible reasoning summary, streamed before the answer. */
  reasoning?: string;
  /** How long the agent thought, once it finished. */
  reasoningMs?: number;
  citations?: ChatCitation[];
  code?: ChatCode;
  error?: string;
}

export interface ChatThread {
  id: string;
  repoFullName: string;
  prNumber: number;
  prTitle: string;
  reviewId?: string;
  updatedAt: number;
  messages: ChatMessage[];
}

/** What a new message is about: the PR (and review) picked in the selector. */
export interface ChatTarget {
  repoFullName: string;
  prNumber: number;
  prTitle: string;
  reviewId?: string;
}

export function targetKey(target: Pick<ChatTarget, "repoFullName" | "prNumber">): string {
  return `${target.repoFullName}#${target.prNumber}`;
}

/* -------------------------------------------------------------------------------------------------------------------
 * Live Ember function references
 * ----------------------------------------------------------------------------------------------------------------- */

export type LiveChatMessageDoc = Omit<ChatMessage, "id"> & { _id: string };
export type LiveChatThreadDoc = Omit<ChatThread, "id" | "messages"> & { _id: string; messages: LiveChatMessageDoc[] };

export interface SendMessageArgs {
  /** Continue a thread; omit to start one for `repoFullName#prNumber`. */
  threadId?: string;
  repoFullName: string;
  prNumber: number;
  reviewId?: string;
  text: string;
}

export const CHAT_REFS = {
  listThreads: makeFunctionReference<"query", Record<string, never>, LiveChatThreadDoc[]>("chat:listThreads"),
  sendMessage: makeFunctionReference<"mutation", SendMessageArgs, { threadId: string }>("chat:sendMessage"),
} as const;

export function toChatThread({ _id, messages, ...doc }: LiveChatThreadDoc): ChatThread {
  return {
    id: _id,
    ...doc,
    messages: messages.map(({ _id: messageId, ...message }) => ({ id: messageId, ...message })),
  };
}

/* -------------------------------------------------------------------------------------------------------------------
 * Context
 * ----------------------------------------------------------------------------------------------------------------- */

export type SendOutcome = { ok: true; threadId: string } | { ok: false; error: string };

export interface ChatDataValue {
  mode: "live" | "preview";
  loading: boolean;
  /** Set when the live API has no `chat:*` functions yet, or refused the query. */
  error: string | null;
  /** Most recently active first. */
  threads: ChatThread[];
  send: (target: ChatTarget, text: string, threadId?: string) => Promise<SendOutcome>;
  /** Stops a streaming answer (preview only: live answers finish on the server). */
  stop?: (threadId: string) => void;
}

export const ChatDataContext = createContext<ChatDataValue | null>(null);

/** `@prunae` threads of the active org: live Ember subscriptions, or the preview workspace's scripted agent. */
export function useChatData(): ChatDataValue {
  const ctx = useContext(ChatDataContext);
  if (!ctx) throw new Error("useChatData must be used inside <ChatDataProvider>");
  return ctx;
}

export const CHAT_MAX_LENGTH = 4000;

/** Whether the thread's last answer is still streaming. */
export function isStreaming(thread: Pick<ChatThread, "messages"> | null | undefined): boolean {
  const last = thread?.messages.at(-1);
  return last?.role === "assistant" && last.status === "streaming";
}

export const TOOL_LABEL: Record<ChatTool, string> = {
  read_file: "read_file",
  search_repo: "search_repo",
  get_pr_diff: "get_pr_diff",
};
