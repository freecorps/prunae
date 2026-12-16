import { Archive } from "lucide-react";
import { LiveLabel } from "@/components/reviews/review-badges";
import { formatBytes, formatLatency, type BacktestFixture, type FixtureArmResult } from "@/lib/use-quality-data";
import { cn } from "@/lib/utils";

const HEAD = "py-2 text-[11px] font-medium tracking-wide text-muted-foreground uppercase";

export interface FixturesTableProps {
  fixtures: readonly BacktestFixture[];
  /** The run is still replaying: unscored fixtures read as queued. */
  running: boolean;
}

/** The R2-archived PR snapshots a run replayed, with each arm's catch and latency on that PR. */
export function FixturesTable({ fixtures, running }: FixturesTableProps) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] text-[12.5px]" aria-label="R2 fixtures">
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className={cn(HEAD, "pl-4 text-left")}>
              Pull request
            </th>
            <th scope="col" className={cn(HEAD, "text-left")}>
              R2 bundle
            </th>
            <th scope="col" className={cn(HEAD, "text-right")}>
              Labelled
            </th>
            <th scope="col" className={cn(HEAD, "text-right")}>
              A caught
            </th>
            <th scope="col" className={cn(HEAD, "text-right")}>
              B caught
            </th>
            <th scope="col" className={cn(HEAD, "pr-4 text-right")}>
              Latency A / B
            </th>
          </tr>
        </thead>
        <tbody>
          {fixtures.map((fixture) => (
            <tr key={fixture.id} className="border-b border-border/60 last:border-0" data-fixture={fixture.id}>
              <th
                scope="row"
                aria-label={`${fixture.repoFullName}#${fixture.prNumber} ${fixture.title}`}
                className="max-w-0 py-1.5 pl-4 text-left font-normal"
              >
                <span className="flex items-baseline gap-1.5">
                  <span className="shrink-0 font-mono text-[11.5px] text-muted-foreground">
                    {fixture.repoFullName.split("/")[1]}#{fixture.prNumber}
                  </span>
                  <span className="truncate" title={fixture.title}>
                    {fixture.title}
                  </span>
                </span>
              </th>
              <td className="max-w-0 py-1.5 pr-3">
                <span className="flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                  <Archive className="size-3 shrink-0" aria-hidden="true" />
                  <span className="truncate" title={fixture.r2Key}>
                    {fixture.r2Key}
                  </span>
                  <span className="shrink-0 text-muted-foreground/70">{formatBytes(fixture.sizeBytes)}</span>
                </span>
              </td>
              <td className="py-1.5 text-right font-mono tabular-nums">{fixture.groundTruth}</td>
              <CaughtCell result={fixture.a} truth={fixture.groundTruth} running={running} />
              <CaughtCell result={fixture.b} truth={fixture.groundTruth} running={running} />
              <td className="py-1.5 pr-4 text-right font-mono text-[11.5px] text-muted-foreground tabular-nums">
                {fixture.a && fixture.b
                  ? `${formatLatency(fixture.a.latencyMs)} / ${formatLatency(fixture.b.latencyMs)}`
                  : "—"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CaughtCell({
  result,
  truth,
  running,
}: {
  result: FixtureArmResult | undefined;
  truth: number;
  running: boolean;
}) {
  if (!result) {
    return (
      <td className="py-1.5 text-right text-[11.5px] text-muted-foreground">
        {running ? <LiveLabel className="text-[11.5px]">queued</LiveLabel> : "—"}
      </td>
    );
  }
  const full = result.matched === truth;
  return (
    <td className="py-1.5 text-right font-mono tabular-nums">
      <span className={cn(full ? "text-foreground" : "text-muted-foreground")}>
        {result.matched}/{truth}
      </span>
      {result.found > result.matched ? (
        <span className="ml-1 text-[11px] text-muted-foreground" title="False positives">
          +{result.found - result.matched}
        </span>
      ) : null}
    </td>
  );
}
