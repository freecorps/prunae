import { makeFunctionReference } from "@freecorps/ember-client";
import { useMutation, useQueryState } from "@freecorps/ember-react";
import { Check, Copy, Plus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSession } from "@/lib/session";

/* -------------------------------------------------------------------------------------------------------------------
 * Access tokens for reviews of local changes (`localReviews:*Token*` on the org shard). Each member sees their own.
 * ----------------------------------------------------------------------------------------------------------------- */

export interface LocalTokenRow {
  id: string;
  name: string;
  /** Its last characters. */
  hint: string;
  createdAt: number;
  expiresAt: number;
  expired: boolean;
  lastUsedAt?: number;
}

export interface NewLocalToken {
  name: string;
  hash: string;
  hint: string;
}

const REFS = {
  list: makeFunctionReference<"query", Record<string, never>, LocalTokenRow[]>("localReviews:listTokens"),
  create: makeFunctionReference<"mutation", NewLocalToken, { id: string; expiresAt: number }>(
    "localReviews:createToken",
  ),
  revoke: makeFunctionReference<"mutation", { tokenId: string }, null>("localReviews:revokeToken"),
} as const;

/** A new token, made here so only its hash is sent to the API. */
async function mintToken(): Promise<{ token: string; hash: string; hint: string }> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const secret = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const token = `prl_${secret}`;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return {
    token,
    hash: Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""),
    hint: token.slice(-4),
  };
}

export function LocalReviewTokens() {
  const { activeOrg, client, session } = useSession();
  if (session?.mode !== "live") return <PreviewTokens />;
  // Tokens belong to an organization: a personal workspace has none.
  if (client && activeOrg && !activeOrg.id.startsWith("personal_")) return <LiveTokens shard={activeOrg.shard} />;
  return <p className="text-[12.5px] text-muted-foreground">Open an organization to manage its tokens.</p>;
}

function LiveTokens({ shard }: { shard: string }) {
  const state = useQueryState(REFS.list, {}, { shard });
  const create = useMutation(REFS.create, { shard });
  const revoke = useMutation(REFS.revoke, { shard });
  return (
    <TokenManager
      tokens={state.data ?? null}
      error={state.error?.message ?? null}
      onCreate={async (input) => {
        await create(input);
      }}
      onRevoke={async (tokenId) => {
        await revoke({ tokenId });
      }}
    />
  );
}

function PreviewTokens() {
  const [tokens, setTokens] = useState<LocalTokenRow[]>([]);
  return (
    <TokenManager
      tokens={tokens}
      error={null}
      onCreate={async ({ name, hint }) => {
        const createdAt = Date.now();
        const row = {
          id: crypto.randomUUID(),
          name,
          hint,
          createdAt,
          expiresAt: createdAt + 90 * 864e5,
          expired: false,
        };
        setTokens((prev) => [row, ...prev]);
      }}
      onRevoke={async (id) => setTokens((prev) => prev.filter((token) => token.id !== id))}
    />
  );
}

const day = (at: number) => new Date(at).toLocaleDateString(undefined, { dateStyle: "medium" });

export function TokenManager({
  tokens,
  error,
  onCreate,
  onRevoke,
}: {
  tokens: LocalTokenRow[] | null;
  error: string | null;
  onCreate: (input: NewLocalToken) => Promise<void>;
  onRevoke: (id: string) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<string | null>(null);

  const act = async (work: () => Promise<void>, failure: string) => {
    setBusy(true);
    try {
      await work();
    } catch (cause) {
      toast.error(failure, { description: cause instanceof Error ? cause.message : undefined });
    } finally {
      setBusy(false);
    }
  };

  const submit = () =>
    act(async () => {
      const { token, hash, hint } = await mintToken();
      await onCreate({ name: name.trim(), hash, hint });
      setCreated(token);
      setName("");
    }, "Couldn't create the token");

  return (
    <div className="space-y-3">
      {created ? <CreatedToken token={created} onDone={() => setCreated(null)} /> : null}
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim() && !busy) void submit();
        }}
      >
        <Input
          aria-label="Token name"
          placeholder="Where you will use it, e.g. work laptop"
          maxLength={60}
          value={name}
          onChange={(event) => setName(event.target.value)}
          className="h-8 min-w-0 flex-1 text-[13px]"
        />
        <Button type="submit" size="sm" disabled={busy || !name.trim()} className="pressable h-8 gap-1.5 text-[12px]">
          <Plus className="size-3.5" aria-hidden="true" />
          Create token
        </Button>
      </form>
      {error ? (
        <p role="alert" className="text-[12.5px] text-destructive">
          Couldn't load your tokens: {error}
        </p>
      ) : tokens === null ? (
        <p className="text-[12.5px] text-muted-foreground">Loading…</p>
      ) : tokens.length === 0 ? (
        <p className="text-[12.5px] text-muted-foreground">You have no tokens.</p>
      ) : (
        <ul className="m-0 list-none divide-y divide-border border-t border-border p-0">
          {tokens.map((token) => (
            <li key={token.id} className="flex items-center justify-between gap-4 py-2.5 last:pb-0">
              <div className="min-w-0">
                <p className="truncate text-[13px]">
                  {token.name} <span className="font-mono text-[11.5px] text-muted-foreground">…{token.hint}</span>
                </p>
                <p className="text-[12px] text-muted-foreground">
                  {token.expired ? "Expired" : "Expires"} {day(token.expiresAt)} ·{" "}
                  {token.lastUsedAt ? `last used ${day(token.lastUsedAt)}` : "never used"}
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                aria-label={`Revoke ${token.name}`}
                className="pressable h-7 shrink-0 px-2 text-[12px] text-destructive hover:text-destructive"
                onClick={() => void act(() => onRevoke(token.id), "Couldn't revoke the token")}
              >
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function CreatedToken({ token, onDone }: { token: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
    } catch {
      toast.error("Couldn't copy the token");
    }
  };
  return (
    <output className="block space-y-2 rounded-lg border border-border bg-muted/40 p-3">
      <p className="text-[12.5px]">Copy this token now. It won't be shown again.</p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 font-mono text-[11.5px] break-all">
          {token}
        </code>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={copied ? "Token copied" : "Copy token"}
          className="pressable size-7 shrink-0"
          onClick={() => void copy()}
        >
          {copied ? <Check className="size-3.5 text-success" aria-hidden="true" /> : <Copy className="size-3.5" />}
        </Button>
        <Button type="button" size="sm" variant="outline" className="pressable h-7 px-2 text-[12px]" onClick={onDone}>
          Done
        </Button>
      </div>
    </output>
  );
}
