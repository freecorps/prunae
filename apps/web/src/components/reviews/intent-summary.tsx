import type { ReviewDetail } from "./types";

export function IntentSummary({ rows, repo, sha }: { rows: ReviewDetail["intent"]; repo: string; sha: string }) {
  if (!rows?.length) return null;
  const base = `https://github.com/${repo}`;
  return (
    <table className="mb-5 w-full table-fixed text-left text-[13px]">
      <caption className="pb-2 text-left font-semibold">Acceptance criteria</caption>
      <thead className="text-muted-foreground">
        <tr>
          <th className="w-1/2">Issue requirement</th>
          <th>Evidence</th>
        </tr>
      </thead>
      <tbody className="wrap-anywhere">
        {rows.map((row) => (
          <tr key={row.id} className="border-t align-top">
            <td className="py-2 pr-3">
              <a
                className="font-mono text-xs underline"
                target="_blank"
                rel="noreferrer"
                href={`${base}/issues/${row.issue}`}
              >
                #{row.issue} · L{row.line}
              </a>
              <p>{row.text}</p>
            </td>
            <td className="py-2">
              <span
                className={
                  row.status === "contradicted"
                    ? "text-destructive"
                    : row.status === "met"
                      ? "text-success"
                      : "text-muted-foreground"
                }
              >
                {{ met: "Met", contradicted: "Contradicted", inconclusive: "Inconclusive" }[row.status]}
              </span>
              {row.path && row.codeLine ? (
                <a
                  className="block font-mono text-xs underline"
                  target="_blank"
                  rel="noreferrer"
                  href={`${base}/blob/${sha}/${row.path.split("/").map(encodeURIComponent).join("/")}#L${row.codeLine}`}
                >
                  {row.path}:{row.codeLine}
                </a>
              ) : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
