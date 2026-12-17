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
      <table className="w-full min-w-[680px] table-fixed text-[12.5px]" aria-label="R2 fixtures">
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className={cn(HEAD, "pl-4 text-left")}>
              Pull request
            </th>
            <th scope="col" className={cn(HEAD, "w-[88px] text-right")}>
              Bundle
            </th>
            <th scope="col" className={cn(HEAD, "w-[76px] text-right")}>
              Labelled
            </th>
            <th scope="col" className={cn(HEAD, "w-[76px] text-right")}>
              A caught
            </th>
            <th scope="col" className={cn(HEAD, "w-[76px] text-right")}>
              B caught
            </th>
            <th scope="col" className={cn(HEAD, "w-[132px] pr-4 text-right")}>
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
                className="py-2 pl-4 text-left font-normal"
              >
                <span className="block leading-snug text-pretty">
                  <span className="mr-1.5 font-mono text-[11.5px] whitespace-nowrap text-muted-foreground">
                    {fixture.repoFullName.split("/")[1]}#{fixture.prNumber}
                  </span>
                  {fixture.title}
                </span>
              </th>
              <td className="py-2 text-right">
                <span
                  className="relative inline-flex cursor-help items-center gap-1.5 font-mono text-[11px] text-muted-foreground tabular-nums"
                  title={fixture.r2Key}
                >
                  <Archive className="size-3 shrink-0" aria-hidden="true" />
                  {formatBytes(fixture.sizeBytes)}
                  <span className="sr-only">{fixture.r2Key}</span>
                </span>
              </td>
              <td className="py-2 text-right font-mono tabular-nums">{fixture.groundTruth}</td>
              <CaughtCell result={fixture.a} truth={fixture.groundTruth} running={running} />
              <CaughtCell result={fixture.b} truth={fixture.groundTruth} running={running} />
              <td className="py-2 pr-4 text-right font-mono text-[11.5px] text-muted-foreground tabular-nums">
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
      <td className="py-2 text-right text-[11.5px] text-muted-foreground">
        {running ? <LiveLabel className="text-[11.5px]">queued</LiveLabel> : "—"}
      </td>
    );
  }
  const full = result.matched === truth;
  return (
    <td className="py-2 text-right font-mono tabular-nums">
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
