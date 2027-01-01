import { makeFunctionReference } from "@freecorps/ember-client";
import { useMutation, useQueryState } from "@freecorps/ember-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSession } from "@/lib/session";

/* -------------------------------------------------------------------------------------------------------------------
 * The member's own weekly digest emails (`digestEmail:*` on the org shard): an address counts once its code came back.
 * ----------------------------------------------------------------------------------------------------------------- */

export interface DigestEmailState {
  /** Whether the server can send emails. */
  available: boolean;
  /** Where the digest goes. */
  address: string | null;
  /** Address that waits for its code. */
  pending: string | null;
}

export type ConfirmResult = "confirmed" | "wrong" | "expired";

const REFS = {
  get: makeFunctionReference<"query", Record<string, never>, DigestEmailState>("digestEmail:get"),
  request: makeFunctionReference<"mutation", { address: string }, null>("digestEmail:requestCode"),
  confirm: makeFunctionReference<"mutation", { code: string }, ConfirmResult>("digestEmail:confirm"),
  turnOff: makeFunctionReference<"mutation", Record<string, never>, null>("digestEmail:turnOff"),
} as const;

const NOTE = "text-[12.5px] text-muted-foreground";

export function DigestEmailSettings() {
  const { activeOrg, client, session } = useSession();
  if (session?.mode !== "live") return <PreviewDigestEmail />;
  // Membership belongs to an organization: a personal workspace has none.
  if (client && activeOrg && !activeOrg.id.startsWith("personal_")) return <LiveDigestEmail shard={activeOrg.shard} />;
  return <p className={NOTE}>Open an organization to get its digest.</p>;
}

function LiveDigestEmail({ shard }: { shard: string }) {
  const state = useQueryState(REFS.get, {}, { shard });
  const request = useMutation(REFS.request, { shard });
  const confirm = useMutation(REFS.confirm, { shard });
  const turnOff = useMutation(REFS.turnOff, { shard });
  return (
    <DigestEmailForm
      state={state.data ?? null}
      error={state.error?.message ?? null}
      onRequest={async (address) => {
        await request({ address });
      }}
      onConfirm={(code) => confirm({ code })}
      onTurnOff={async () => {
        await turnOff({});
      }}
    />
  );
}

function PreviewDigestEmail() {
  const [state, setState] = useState<DigestEmailState>({ available: true, address: null, pending: null });
  return (
    <DigestEmailForm
      state={state}
      error={null}
      onRequest={async (pending) => setState((prev) => ({ ...prev, pending }))}
      onConfirm={async () => {
        setState((prev) => ({ ...prev, address: prev.pending, pending: null }));
        return "confirmed";
      }}
      onTurnOff={async () => setState({ available: true, address: null, pending: null })}
    />
  );
}

export function DigestEmailForm({
  state,
  error,
  onRequest,
  onConfirm,
  onTurnOff,
}: {
  state: DigestEmailState | null;
  error: string | null;
  onRequest: (address: string) => Promise<void>;
  onConfirm: (code: string) => Promise<ConfirmResult>;
  onTurnOff: () => Promise<void>;
}) {
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (error) {
    return (
      <p role="alert" className="text-[12.5px] text-destructive">
        Couldn't load your digest settings: {error}
      </p>
    );
  }
  if (state === null) return <p className={NOTE}>Loading…</p>;

  const act = async (work: () => Promise<void>, failure: string) => {
    setBusy(true);
    setProblem(null);
    try {
      await work();
    } catch (cause) {
      toast.error(failure, { description: cause instanceof Error ? cause.message : undefined });
    } finally {
      setBusy(false);
    }
  };
  const turnOff = (failure: string) => void act(onTurnOff, failure);

  if (state.address) {
    return (
      <div className="flex items-center justify-between gap-4">
        <p className="min-w-0 text-[13px] break-words">
          Sent to <span className="font-medium">{state.address}</span>
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          className="pressable h-7 shrink-0 px-2 text-[12px]"
          onClick={() => turnOff("Couldn't turn off the emails")}
        >
          Turn off
        </Button>
      </div>
    );
  }
  if (!state.available) return <p className={NOTE}>This server isn't set up to send emails.</p>;

  if (state.pending) {
    const submit = () =>
      act(async () => {
        const result = await onConfirm(code);
        setCode("");
        if (result === "wrong") setProblem("That code is wrong. Try again.");
        if (result === "expired") setProblem("That code no longer works. Send a new one.");
      }, "Couldn't confirm the code");
    return (
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (code.length === 6 && !busy) void submit();
        }}
      >
        <p className="text-[12.5px] break-words text-muted-foreground">
          We sent a 6-digit code to <span className="text-foreground">{state.pending}</span>. It expires in 15 minutes.
        </p>
        <div className="flex items-center gap-2">
          <Input
            aria-label="Confirmation code"
            aria-describedby={problem ? "digest-email-problem" : undefined}
            aria-invalid={problem !== null}
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="000000"
            value={code}
            onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
            className="h-8 w-28 font-mono text-[13px] tabular-nums"
          />
          <Button
            type="submit"
            size="sm"
            disabled={busy || code.length !== 6}
            className="pressable h-8 px-3 text-[12px]"
          >
            Confirm
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            className="pressable h-8 px-2 text-[12px]"
            onClick={() => turnOff("Couldn't cancel")}
          >
            Cancel
          </Button>
        </div>
        <Problem text={problem} />
      </form>
    );
  }

  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (address.trim() && !busy) void act(() => onRequest(address.trim()), "Couldn't send the code");
      }}
    >
      <div className="flex items-center gap-2">
        <Input
          type="email"
          aria-label="Email for the digest"
          autoComplete="email"
          placeholder="you@company.com"
          maxLength={254}
          value={address}
          onChange={(event) => setAddress(event.target.value)}
          className="h-8 min-w-0 flex-1 text-[13px]"
        />
        <Button type="submit" size="sm" disabled={busy || !address.trim()} className="pressable h-8 px-3 text-[12px]">
          Send code
        </Button>
      </div>
      <Problem text={problem} />
    </form>
  );
}

function Problem({ text }: { text: string | null }) {
  return text ? (
    <p id="digest-email-problem" role="alert" className="text-[12.5px] text-destructive">
      {text}
    </p>
  ) : null;
}
