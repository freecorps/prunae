import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useSession } from "@/lib/session";
import { LIVE_REFS } from "@/lib/use-reviews-data";
import type { PackageBreakRow, PackageLocations, ReviewDetail } from "./types";

/** Exports this pull request takes away while other repositories of the organization import them. Dashboard only. */
export function ReviewPackageAlerts({ detail }: { detail: ReviewDetail }) {
  const { activeOrg, client, githubAccessToken } = useSession();
  const reviewId = detail.review.id;
  return (
    <PackageAlerts
      key={reviewId}
      packages={detail.packages}
      repo={detail.review.repoFullName}
      onLocate={async () => {
        if (!client || !activeOrg) throw new Error("Not connected.");
        // Without a token (email-only accounts) the server names no repository.
        const token = await githubAccessToken?.();
        return client.action(
          LIVE_REFS.packageLocations,
          { reviewId, ...(token ? { githubAccessToken: token } : {}) },
          { shard: activeOrg.shard },
        );
      }}
    />
  );
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const fileUrl = (repo: string, sha: string, path: string, line: number) =>
  `https://github.com/${repo}/blob/${sha}/${path.split("/").map(encodeURIComponent).join("/")}#L${line}`;

/** What an import of it would name: `@acme/ui/react`. */
function specifier({ package: name, subpath }: PackageBreakRow): string {
  return subpath === undefined || subpath === "." ? name : `${name}${subpath.slice(1)}`;
}

function verdict({ kind, certain }: PackageBreakRow): string {
  if (kind === "name") return certain ? "No longer exported" : "May no longer be exported";
  if (kind === "entry") return certain ? "Entry point removed" : "Entry point may be gone";
  return certain ? "Package no longer published" : "Package may no longer be published";
}

export function PackageAlerts({
  packages,
  repo,
  onLocate,
}: {
  packages: ReviewDetail["packages"];
  repo: string;
  onLocate: () => Promise<PackageLocations | null>;
}) {
  const [locations, setLocations] = useState<PackageLocations | null>(null);
  const [busy, setBusy] = useState(false);
  if (!packages) return null;
  const { status, breaks, more, unread, baseSha } = packages;
  const locate = async () => {
    setBusy(true);
    try {
      const found = await onLocate();
      if (!found) throw new Error("The package index is not available.");
      setLocations(found);
    } catch (cause) {
      toast.error("Couldn't find the lines", { description: cause instanceof Error ? cause.message : undefined });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Impact on other repositories" className="mb-5 rounded-xl border bg-muted/30 p-4 text-[13px]">
      <div className="flex items-center justify-between gap-3">
        <h3 className="font-semibold">Impact on other repositories</h3>
        {breaks.length > 0 && !locations ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="pressable"
            disabled={busy}
            onClick={() => void locate()}
          >
            {busy ? "Checking access…" : "Show where"}
          </Button>
        ) : null}
      </div>
      {status === "pending" ? (
        <p className="mt-1 text-muted-foreground">Comparing exports with the repositories that import them…</p>
      ) : null}
      {status === "unavailable" ? (
        <p className="mt-1 text-muted-foreground">
          The exports could not be compared. This pull request may still break other repositories.
        </p>
      ) : null}
      <ul className="divide-y">
        {breaks.map((item) => (
          <li key={item.index} className="space-y-1 py-2 wrap-anywhere last:pb-0">
            <p>
              <span className={item.certain ? "font-medium text-destructive" : "text-muted-foreground"}>
                {verdict(item)}
              </span>
              {" · "}
              {item.name !== undefined ? (
                <>
                  <code className="font-mono text-xs">{item.name}</code> from{" "}
                </>
              ) : null}
              <code className="font-mono text-xs">{specifier(item)}</code>
            </p>
            <p className="text-muted-foreground">
              Used on {plural(item.uses, "line")} in{" "}
              {plural(item.repositories, "other repository", "other repositories")}
              {baseSha ? (
                <>
                  {" · was at "}
                  <a
                    className="font-mono text-xs underline"
                    target="_blank"
                    rel="noreferrer"
                    href={fileUrl(repo, baseSha, item.path, item.line)}
                  >
                    {item.path}:{item.line}
                  </a>
                </>
              ) : null}
            </p>
            {locations?.repositories.map(({ fullName, sha, breaks: found }) =>
              found
                .filter(({ index }) => index === item.index)
                .map(({ uses, more: rest }) => (
                  <div key={fullName}>
                    <p className="font-medium">{fullName}</p>
                    <ul>
                      {uses.map(({ path, line, range }) => (
                        <li key={`${path}:${line}`}>
                          <a
                            className="font-mono text-xs underline"
                            target="_blank"
                            rel="noreferrer"
                            href={fileUrl(fullName, sha, path, line)}
                          >
                            {path}:{line}
                          </a>{" "}
                          <span className="text-muted-foreground">
                            declares <code className="font-mono text-xs">{range}</code>
                          </span>
                        </li>
                      ))}
                    </ul>
                    {rest > 0 ? <p className="text-muted-foreground">and {plural(rest, "more line")}</p> : null}
                  </div>
                )),
            )}
          </li>
        ))}
      </ul>
      {more > 0 ? <p className="mt-2 text-muted-foreground">{plural(more, "more removal")} not listed.</p> : null}
      {locations && locations.hidden > 0 ? (
        <p className="mt-2 text-muted-foreground">
          {plural(locations.hidden, "repository", "repositories")} not shown: GitHub did not confirm that you can open{" "}
          {locations.hidden === 1 ? "it" : "them"}. Sign in with GitHub to check again.
        </p>
      ) : null}
      {unread > 0 ? (
        <p className="mt-2 text-muted-foreground">
          {plural(unread, "repository has", "repositories have")} no index yet and could not be compared.
        </p>
      ) : null}
    </section>
  );
}
