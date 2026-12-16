import { ArrowUp, Square } from "lucide-react";
import { forwardRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Button } from "@/components/ui/button";
import { CHAT_MAX_LENGTH } from "@/lib/use-chat-data";
import { cn } from "@/lib/utils";

const isMac = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);

export interface ComposerProps {
  placeholder: string;
  /** An answer is streaming: sending waits, and Stop shows when `onStop` is given. */
  busy: boolean;
  disabled?: boolean;
  onSubmit: (text: string) => Promise<boolean>;
  onStop?: () => void;
}

/**
 * The prompt box. ⌘↵ (Ctrl↵) sends, ↵ adds a line; the text stays put if sending fails. While `@prunae` answers,
 * the send button becomes Stop.
 */
export const Composer = forwardRef<HTMLTextAreaElement, ComposerProps>(function Composer(
  { placeholder, busy, disabled = false, onSubmit, onStop },
  ref,
) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const trimmed = text.trim();
  const tooLong = trimmed.length > CHAT_MAX_LENGTH;
  const canSend = trimmed.length > 0 && !tooLong && !busy && !sending && !disabled;

  const send = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!canSend) return;
    setSending(true);
    const ok = await onSubmit(trimmed);
    setSending(false);
    if (ok) setText("");
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <form
      onSubmit={(e) => void send(e)}
      className="rounded-xl border border-border bg-background transition-colors duration-150 focus-within:border-ring/60"
    >
      <label htmlFor="prunae-chat-input" className="sr-only">
        Message @prunae
      </label>
      <textarea
        id="prunae-chat-input"
        ref={ref}
        value={text}
        rows={2}
        disabled={disabled}
        placeholder={placeholder}
        aria-keyshortcuts={isMac ? "Meta+Enter" : "Control+Enter"}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        className="block max-h-40 min-h-14 w-full resize-none bg-transparent px-3 pt-2.5 text-[13px] leading-relaxed outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-60"
      />
      <div className="flex items-center gap-2 px-2 pb-2">
        <span className="pl-1 text-[11px] text-muted-foreground">
          <kbd className="rounded border border-border px-1 font-mono text-[10.5px]">{isMac ? "⌘" : "Ctrl"}</kbd>{" "}
          <kbd className="rounded border border-border px-1 font-mono text-[10.5px]">↵</kbd> to send
        </span>
        {tooLong ? (
          <span role="alert" className="font-mono text-[11px] text-destructive tabular-nums">
            {trimmed.length}/{CHAT_MAX_LENGTH}
          </span>
        ) : null}
        {busy && onStop ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="pressable ml-auto h-7 gap-1.5 px-2.5 text-[12px]"
            onClick={onStop}
          >
            <Square className="size-3 fill-current" aria-hidden="true" />
            Stop
          </Button>
        ) : (
          <Button
            type="submit"
            size="sm"
            aria-label="Send message"
            disabled={!canSend}
            className={cn(
              "pressable ml-auto size-7 p-0 disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100",
              canSend && "bg-ember text-background hover:bg-ember/90",
            )}
          >
            <ArrowUp className="size-4" aria-hidden="true" />
          </Button>
        )}
      </div>
    </form>
  );
});
