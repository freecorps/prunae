import type { ReviewDetail } from "./types";

const labels = {
  infrastructure: "Runner failure",
  test: "Test failure",
  compiler: "Compiler error",
  job: "Job failure",
};

export function CiSummary({ ci, repo }: { ci: ReviewDetail["ci"]; repo: string }) {
  if (!ci?.length) return null;
  return (
    <section aria-label="CI failures" className="mb-5 rounded-xl border bg-muted/30 p-4 text-[13px]">
      <h3 className="font-semibold">CI failures</h3>
      <ul className="divide-y">
        {ci.map(({ runId, attempt, jobId, step, testFile, kind, state, location }) => (
          <li key={runId} className="pt-2 pb-2 last:pb-0">
            <a
              href={`https://github.com/${repo}/actions/runs/${runId}/${jobId ? `job/${jobId}` : `attempts/${attempt}`}`}
              target="_blank"
              rel="noreferrer"
              className="font-medium underline underline-offset-4"
            >
              {labels[kind]} &middot; {jobId ? `Job ${jobId}` : `Run ${runId}`}
              {step ? ` \u00b7 Step ${step}` : ""}
            </a>
            <p className="mt-1 text-muted-foreground wrap-anywhere">
              {testFile ? <code className="block">{testFile}</code> : null}
              {state === "unavailable" ? (
                "Diagnostics unavailable. Check the run on GitHub."
              ) : kind === "infrastructure" ? (
                "Check runner availability and retry the job."
              ) : location ? (
                <>
                  The error points to{" "}
                  <code>
                    {location.path}:{location.line}
                  </code>{" "}
                  in the diff. Rerun the failing step to verify.
                </>
              ) : (
                "No changed line confirmed. Inspect the failing step on GitHub."
              )}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}
