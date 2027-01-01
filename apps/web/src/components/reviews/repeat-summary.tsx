import type { FunctionPlace, ReviewDetail } from "./types";

/** Functions this pull request adds that the repository already has. Shown only in the dashboard. */
export function RepeatSummary({
  repeats: check,
  repo,
  sha,
}: {
  repeats: ReviewDetail["repeats"];
  repo: string;
  sha: string;
}) {
  if (!check) return null;
  const { status, repeats, unsettled } = check;
  const place = ({ name, path, line }: FunctionPlace) => (
    <>
      <code className="font-mono text-xs">{name}</code> in{" "}
      <a
        className="font-mono text-xs underline"
        target="_blank"
        rel="noreferrer"
        href={`https://github.com/${repo}/blob/${sha}/${path.split("/").map(encodeURIComponent).join("/")}#L${line}`}
      >
        {path}:{line}
      </a>
    </>
  );
  return (
    <section aria-label="Repeated functions" className="mb-5 rounded-xl border bg-muted/30 p-4 text-[13px]">
      <h3 className="font-semibold">Repeated functions</h3>
      {status === "pending" ? (
        <p className="mt-1 text-muted-foreground">Comparing the new functions with the ones the repository has…</p>
      ) : null}
      {status === "unavailable" ? (
        <p className="mt-1 text-muted-foreground">
          The new functions could not be compared. Some may repeat what the repository already has.
        </p>
      ) : null}
      <ul className="divide-y">
        {repeats.map(({ added, existing, reason }) => (
          <li key={`${added.path}:${added.line}`} className="space-y-1 py-2 wrap-anywhere last:pb-0">
            <p>New: {place(added)}</p>
            <p>Already there: {place(existing)}</p>
            <p className="text-muted-foreground">{reason}</p>
          </li>
        ))}
      </ul>
      {unsettled > 0 ? (
        <p className="mt-2 text-muted-foreground">
          {unsettled === 1 ? "1 similar function was" : `${unsettled} similar functions were`} not compared.
        </p>
      ) : null}
    </section>
  );
}
