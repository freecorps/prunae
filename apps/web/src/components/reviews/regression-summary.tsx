import type { ReviewDetail } from "./types";

/** Bugs corrected in the past that this pull request may bring back. Shown only in the dashboard. */
export function RegressionSummary({
  regressions,
  repo,
  sha,
}: {
  regressions: ReviewDetail["regressions"];
  repo: string;
  sha: string;
}) {
  if (!regressions) return null;
  const base = `https://github.com/${repo}`;
  return (
    <section aria-label="Known regressions" className="mb-5 rounded-xl border bg-muted/30 p-4 text-[13px]">
      <h3 className="font-semibold">Known regressions</h3>
      {regressions.unavailable ? (
        <p className="mt-1 text-muted-foreground">
          Regression memory could not be compared with this pull request. It may still bring a corrected bug back.
        </p>
      ) : null}
      {regressions.pending ? (
        <p className="mt-1 text-muted-foreground">Comparing this pull request with corrected bugs…</p>
      ) : null}
      <ul className="divide-y">
        {regressions.checks.map((check) => (
          <li key={check.id} className="space-y-1 py-2 wrap-anywhere last:pb-0">
            <p>
              <span className={check.status === "alert" ? "font-medium text-destructive" : "text-muted-foreground"}>
                {check.status === "alert" ? "Brings a corrected bug back" : "Not settled, check by hand"}
              </span>
              {" · "}
              <a
                className="font-mono text-xs underline"
                target="_blank"
                rel="noreferrer"
                href={`${base}/blob/${sha}/${check.path.split("/").map(encodeURIComponent).join("/")}#L${check.line}`}
              >
                {check.path}:{check.line}
              </a>
            </p>
            <p>{check.condition}</p>
            {check.reason ? <p className="text-muted-foreground">{check.reason}</p> : null}
            <p className="text-muted-foreground">
              Bug from{" "}
              <a className="underline" target="_blank" rel="noreferrer" href={`${base}/pull/${check.prNumber}`}>
                #{check.prNumber}
              </a>
              , {check.fixKind === "revert" ? "reverted" : "fixed"} in{" "}
              <a
                className="font-mono text-xs underline"
                target="_blank"
                rel="noreferrer"
                href={`${base}/commit/${check.fixSha}`}
              >
                {check.fixSha.slice(0, 7)}
              </a>
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}
