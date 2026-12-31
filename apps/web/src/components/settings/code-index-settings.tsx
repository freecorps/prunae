import { makeFunctionReference } from "@freecorps/ember-client";
import { useMutation, useQueryState } from "@freecorps/ember-react";
import { RefreshCw, X } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { formatAgo } from "@/components/reviews/format";
import { useNow } from "@/components/reviews/use-now";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useSession } from "@/lib/session";
import { useReviewsData } from "@/lib/use-reviews-data";
import { cn } from "@/lib/utils";

/* -------------------------------------------------------------------------------------------------------------------
 * Repositories in the package index (`codeIndex:*` on the org shard). Shared by the organization.
 * ----------------------------------------------------------------------------------------------------------------- */

export interface CodeIndexRow {
  repoId: string;
  fullName: string;
  /** Indexed for the packages it publishes. */
  exports: boolean;
  /** Indexed for the packages it uses. */
  imports: boolean;
  status: "queued" | "indexing" | "ready" | "failed";
  error?: string;
  sha?: string;
  indexedAt?: number;
  counts?: { files: number; packages: number; names: number; uses: number; skipped: number };
}

export interface CodeIndexRoles {
  repoId: string;
  exports: boolean;
  imports: boolean;
}

const REFS = {
  list: makeFunctionReference<"query", Record<string, never>, CodeIndexRow[]>("codeIndex:list"),
  setRoles: makeFunctionReference<"mutation", CodeIndexRoles, null>("codeIndex:setRoles"),
  refresh: makeFunctionReference<"mutation", { repoId: string }, null>("codeIndex:refresh"),
} as const;

const ERRORS: Readonly<Record<string, string>> = {
  no_access: "Prunae can no longer read this repository. Check the GitHub App's access.",
  too_large: "The repository is too large to index.",
  unreadable: "GitHub's copy of the repository could not be read.",
  empty_repository: "The repository has no commits.",
  github_unavailable: "GitHub did not answer.",
  storage_unavailable: "Storage is not available.",
  timed_out: "Reading it took too long.",
};

export function CodeIndexSettings() {
  const { activeOrg, client, session } = useSession();
  if (session?.mode !== "live") return <PreviewIndex />;
  // A personal workspace has no repositories.
  if (client && activeOrg && !activeOrg.id.startsWith("personal_")) return <LiveIndex shard={activeOrg.shard} />;
  return <p className="text-[12.5px] text-muted-foreground">Open an organization to pick its repositories.</p>;
}

function useInstalled() {
  return useReviewsData()
    .repositories.filter((repo) => repo.enabled)
    .map(({ id, fullName }) => ({ id, fullName }))
    .sort((a, b) => a.fullName.localeCompare(b.fullName));
}

function LiveIndex({ shard }: { shard: string }) {
  const state = useQueryState(REFS.list, {}, { shard });
  const setRoles = useMutation(REFS.setRoles, { shard });
  const refresh = useMutation(REFS.refresh, { shard });
  return (
    <CodeIndexManager
      rows={state.data ?? null}
      repositories={useInstalled()}
      error={state.error?.message ?? null}
      onRoles={async (roles) => {
        await setRoles(roles);
      }}
      onRefresh={async (repoId) => {
        await refresh({ repoId });
      }}
    />
  );
}

function PreviewIndex() {
  const repositories = useInstalled();
  const [rows, setRows] = useState<CodeIndexRow[]>([]);
  return (
    <CodeIndexManager
      rows={rows}
      repositories={repositories}
      error={null}
      onRoles={async ({ repoId, exports, imports }) =>
        setRows((prev) => {
          const rest = prev.filter((row) => row.repoId !== repoId);
          const fullName = repositories.find((repo) => repo.id === repoId)?.fullName ?? repoId;
          const next =
            exports || imports ? [...rest, { repoId, fullName, exports, imports, status: "queued" as const }] : rest;
          return next.sort((a, b) => a.fullName.localeCompare(b.fullName));
        })
      }
      onRefresh={async () => undefined}
    />
  );
}

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;

function summary(row: CodeIndexRow, now: number): string {
  if (row.status === "queued") return "Waiting to be read…";
  if (row.status === "indexing") return "Reading the default branch…";
  const failure = row.status === "failed" ? (ERRORS[row.error ?? ""] ?? "The last read failed.") : null;
  if (!row.counts || !row.sha) return failure ?? "Not read yet.";
  const parts = [
    ...(row.exports ? [`${plural(row.counts.packages, "package")}, ${plural(row.counts.names, "exported name")}`] : []),
    ...(row.imports ? [plural(row.counts.uses, "package use")] : []),
    ...(row.counts.skipped > 0 ? [`${plural(row.counts.skipped, "file")} skipped`] : []),
    `at ${row.sha.slice(0, 7)}${row.indexedAt ? `, ${formatAgo(row.indexedAt, now)}` : ""}`,
  ];
  return failure ? `${failure} Still using the index ${parts.at(-1)}.` : parts.join(" · ");
}

export function CodeIndexManager({
  rows,
  repositories,
  error,
  onRoles,
  onRefresh,
}: {
  rows: CodeIndexRow[] | null;
  repositories: { id: string; fullName: string }[];
  error: string | null;
  onRoles: (roles: CodeIndexRoles) => Promise<void>;
  onRefresh: (repoId: string) => Promise<void>;
}) {
  const now = useNow(false);
  const [busy, setBusy] = useState(false);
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

  if (error) {
    return (
      <p role="alert" className="text-[12.5px] text-destructive">
        Couldn't load the package index: {error}
      </p>
    );
  }
  if (rows === null) return <p className="text-[12.5px] text-muted-foreground">Loading…</p>;

  const available = repositories.filter((repo) => !rows.some((row) => row.repoId === repo.id));
  const set = (row: CodeIndexRow, roles: { exports: boolean; imports: boolean }) =>
    void act(() => onRoles({ repoId: row.repoId, ...roles }), `Couldn't update ${row.fullName}`);

  return (
    <div className="space-y-3">
      <Select
        value=""
        disabled={busy || available.length === 0}
        onValueChange={(repoId) =>
          void act(() => onRoles({ repoId, exports: true, imports: true }), "Couldn't add the repository")
        }
      >
        <SelectTrigger aria-label="Add a repository" size="sm" className="w-full text-[13px] sm:w-72">
          <SelectValue placeholder={available.length > 0 ? "Add a repository" : "No other repository to add"} />
        </SelectTrigger>
        <SelectContent>
          {available.map((repo) => (
            <SelectItem key={repo.id} value={repo.id} className="font-mono text-[12px]">
              {repo.fullName}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {rows.length === 0 ? (
        <p className="text-[12.5px] text-muted-foreground">No repository is indexed.</p>
      ) : (
        <ul className="m-0 list-none divide-y divide-border border-t border-border p-0">
          {rows.map((row) => {
            const reading = row.status === "queued" || row.status === "indexing";
            return (
              <li key={row.repoId} className="space-y-2 py-2.5 last:pb-0">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate font-mono text-[12.5px]">{row.fullName}</p>
                    <p
                      className={cn(
                        "text-[12px] text-muted-foreground tabular-nums",
                        row.status === "failed" && "text-destructive",
                      )}
                    >
                      {summary(row, now)}
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      disabled={busy || reading}
                      aria-label={`Read ${row.fullName} again`}
                      title="Read again"
                      className="pressable size-7 text-muted-foreground hover:text-foreground"
                      onClick={() => void act(() => onRefresh(row.repoId), `Couldn't read ${row.fullName} again`)}
                    >
                      <RefreshCw className="size-3.5" aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      disabled={busy}
                      aria-label={`Remove ${row.fullName}`}
                      title="Remove and delete its index"
                      className="pressable size-7 text-muted-foreground hover:text-destructive"
                      onClick={() => set(row, { exports: false, imports: false })}
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                </div>
                <div className="flex flex-wrap gap-x-5 gap-y-1.5">
                  <Role
                    label="Publishes packages"
                    repo={row.fullName}
                    checked={row.exports}
                    disabled={busy || !row.imports}
                    onChange={(exports) => set(row, { exports, imports: row.imports })}
                  />
                  <Role
                    label="Uses packages"
                    repo={row.fullName}
                    checked={row.imports}
                    disabled={busy || !row.exports}
                    onChange={(imports) => set(row, { exports: row.exports, imports })}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** The last role left on cannot be turned off here: removing the repository does that. */
function Role(props: {
  label: string;
  repo: string;
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className="flex items-center gap-2 text-[12px] text-muted-foreground">
      <Switch
        checked={props.checked}
        disabled={props.disabled}
        onCheckedChange={props.onChange}
        aria-label={`${props.label}: ${props.repo}`}
      />
      {props.label}
    </label>
  );
}
