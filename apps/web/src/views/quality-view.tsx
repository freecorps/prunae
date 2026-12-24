import { FlaskConical, History, Play, Plus, RotateCw, Users } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { SegmentedControl } from "@/components/common/segmented-control";
import { BacktestDialog } from "@/components/quality/backtest-dialog";
import { FindingsDiff } from "@/components/quality/findings-diff";
import { FixturesTable } from "@/components/quality/fixtures-table";
import { configSummary, headline } from "@/components/quality/format";
import { ArmBadge, PairedScorecard } from "@/components/quality/paired-scorecard";
import { PeerRecallPanel } from "@/components/quality/peer-recall";
import { BASELINE, CANDIDATE } from "@/components/quality/preview-quality";
import { QualityDataProvider } from "@/components/quality/quality-data-provider";
import { RegressionMemoryPanel } from "@/components/quality/regression-memory";
import { BacktestStatusChip, RunList } from "@/components/quality/run-list";
import { formatAgo } from "@/components/reviews/format";
import { useNow } from "@/components/reviews/use-now";
import { Button } from "@/components/ui/button";
import { useQualityData, type BacktestRun, type StartBacktestArgs } from "@/lib/use-quality-data";
import { cn } from "@/lib/utils";
import { PageHeader } from "@/components/common/page-header";

type Tab = "backtests" | "peers" | "regressions";

interface DialogState {
  open: boolean;
  key: number;
}

/**
 * Quality Lab: paired A/B backtests over R2-archived PRs (precision, recall, F1, latency, spend, and where findings
 * moved between the arms) and the peer-recall scorecard (Prunae against peer bots and post-merge bugfixes, with the
 * positive rules mined from what it missed). Lazily loaded with its data provider.
 */
export function QualityView() {
  return (
    <QualityDataProvider>
      <QualityLab />
    </QualityDataProvider>
  );
}

function QualityLab() {
  const data = useQualityData();
  const [tab, setTab] = useState<Tab>("backtests");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState>({ open: false, key: 0 });
  const running = data.backtests.some((r) => r.status === "running" || r.status === "queued");
  const now = useNow(running, running ? 1000 : 60_000);

  const selected = useMemo(
    () => data.backtests.find((r) => r.id === selectedId) ?? data.backtests[0] ?? null,
    [data.backtests, selectedId],
  );

  const start = async (args: StartBacktestArgs) => {
    const result = await data.startBacktest(args);
    if (result.ok) {
      setSelectedId(result.runId);
      setTab("backtests");
      toast.success("Backtest started", {
        description: `${args.configA.label} vs ${args.configB.label} · ${args.fixtureKeys.length || "all"} fixtures`,
      });
    }
    return result;
  };

  const rerun = async (run: BacktestRun) => {
    const result = await start({
      configA: run.configA,
      configB: run.configB,
      fixtureKeys: run.fixtures.map((f) => f.r2Key),
    });
    if (!result.ok) toast.error("Couldn't start the backtest", { description: result.error });
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Quality Lab"
        description="Paired A/B backtests on archived PRs, and how Prunae recalls what peers and bugfixes found."
        actions={
          <Button
            type="button"
            size="sm"
            className="pressable h-7 gap-1.5 px-2.5 text-[12.5px]"
            onClick={() => setDialog((d) => ({ open: true, key: d.key + 1 }))}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            New backtest
          </Button>
        }
      />

      {data.error ? (
        <p
          role="alert"
          className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-[12.5px] text-muted-foreground"
        >
          Quality Lab is unavailable: {data.error}
        </p>
      ) : null}

      <SegmentedControl
        label="Quality Lab section"
        layoutId="quality-tab"
        variant="underline"
        className="mb-6"
        value={tab}
        onChange={setTab}
        options={[
          {
            id: "backtests",
            label: "A/B backtests",
            icon: <FlaskConical aria-hidden="true" />,
            count: data.backtests.length,
          },
          { id: "peers", label: "Peer recall", icon: <Users aria-hidden="true" /> },
          { id: "regressions", label: "Regressions", icon: <History aria-hidden="true" /> },
        ]}
      />

      {tab === "backtests" ? (
        data.backtests.length === 0 ? (
          <EmptyState loading={data.loading} onStart={() => setDialog((d) => ({ open: true, key: d.key + 1 }))} />
        ) : (
          <div className="grid gap-5 xl:grid-cols-[248px_minmax(0,1fr)]">
            <RunList runs={data.backtests} selectedId={selected?.id ?? null} onSelect={setSelectedId} now={now} />
            {selected ? <RunDetail run={selected} now={now} onRerun={() => void rerun(selected)} /> : null}
          </div>
        )
      ) : tab === "regressions" ? (
        data.regressions ? (
          <RegressionMemoryPanel report={data.regressions} actions={data.regressionActions} now={now} />
        ) : (
          <p
            role={data.regressionsError ? "alert" : "status"}
            className="rounded-xl border border-dashed border-border px-6 py-12 text-center text-[13px] text-muted-foreground"
          >
            {data.regressionsError ?? "Loading regressions…"}
          </p>
        )
      ) : data.peerRecall ? (
        <PeerRecallPanel
          report={data.peerRecall}
          now={now}
          onOpenRules={() => {
            window.location.hash = "#/rules";
          }}
        />
      ) : (
        <div className="rounded-xl border border-dashed border-border px-6 py-12 text-center text-[13px] text-muted-foreground">
          {data.loading
            ? "Loading the peer-recall report…"
            : "No peer-recall report yet. It is built nightly from merged PRs, peer bot comments and bugfix commits."}
        </div>
      )}

      <BacktestDialog
        key={dialog.key}
        open={dialog.open}
        onOpenChange={(open) => setDialog((d) => ({ ...d, open }))}
        initialA={selected?.configA ?? BASELINE}
        initialB={selected?.configB ?? CANDIDATE}
        fixtures={data.fixtureLibrary}
        onStart={start}
      />
    </div>
  );
}

function EmptyState({ loading, onStart }: { loading: boolean; onStart: () => void }) {
  return (
    <div className="rounded-xl border border-dashed border-border px-6 py-14">
      <div className="mx-auto flex max-w-sm flex-col items-center gap-3 text-center">
        <span className="inline-flex size-10 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground">
          <FlaskConical className="size-4.5" aria-hidden="true" />
        </span>
        <p className="text-[13px] font-medium">{loading ? "Loading backtests…" : "No backtests yet"}</p>
        <p className="text-[12.5px] text-muted-foreground">
          Replay archived PRs through two configurations and compare precision, recall, latency and spend.
        </p>
        {loading ? null : (
          <Button type="button" size="sm" className="pressable mt-1 h-7 gap-1.5 text-[12.5px]" onClick={onStart}>
            <Play className="size-3.5" aria-hidden="true" />
            Run first backtest
          </Button>
        )}
      </div>
    </div>
  );
}

function RunDetail({ run, now, onRerun }: { run: BacktestRun; now: number; onRerun: () => void }) {
  const live = run.status === "running" || run.status === "queued";
  const ratio = run.progress.total > 0 ? run.progress.done / run.progress.total : 0;
  return (
    <section aria-label={`Backtest ${run.name}`} className="min-w-0 space-y-4">
      <Card>
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
          <h2 className="font-mono text-[14px] font-medium">{run.name}</h2>
          <BacktestStatusChip run={run} />
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {run.progress.total} fixtures · started {formatAgo(run.createdAt, now)}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="pressable ml-auto h-7 gap-1.5 px-2.5 text-[12.5px]"
            disabled={live}
            onClick={onRerun}
          >
            <RotateCw className="size-3.5" aria-hidden="true" />
            Re-run
          </Button>
        </header>
        {live ? (
          <>
            {/* The native progress carries the value for assistive tech; the hairline below is its visual twin. */}
            <progress
              className="sr-only"
              aria-label="Fixtures scored"
              max={run.progress.total}
              value={run.progress.done}
            />
            <div aria-hidden="true" className="relative h-0.5 overflow-hidden bg-muted">
              <span
                className="absolute inset-0 origin-left bg-ember transition-transform duration-200 ease-[var(--ease-out-strong)] motion-reduce:transition-none"
                style={{ transform: `scaleX(${ratio})` }}
              />
            </div>
          </>
        ) : null}
        {run.error ? (
          <p role="alert" className="border-t border-border px-4 py-2 font-mono text-[11.5px] text-destructive">
            {run.error}
          </p>
        ) : null}
        <div className="grid gap-px border-t border-border bg-border sm:grid-cols-2">
          <ArmSummary arm="A" run={run} />
          <ArmSummary arm="B" run={run} />
        </div>
        {run.scoreA && run.scoreB ? (
          <p className="border-t border-border px-4 py-2.5 text-[12.5px]" data-testid="backtest-headline">
            {live ? <span className="text-muted-foreground">So far · </span> : null}
            {headline(run.scoreA, run.scoreB)}
          </p>
        ) : null}
      </Card>

      {run.scoreA && run.scoreB ? (
        <Card title="Paired scorecard" meta={`${run.progress.done} of ${run.progress.total} fixtures scored`}>
          <PairedScorecard configA={run.configA} configB={run.configB} scoreA={run.scoreA} scoreB={run.scoreB} />
        </Card>
      ) : (
        <Card>
          <p className="px-4 py-8 text-center text-[12.5px] text-muted-foreground">
            Waiting for the first fixture to finish in both arms…
          </p>
        </Card>
      )}

      <Card title="Findings diff" meta="How B's findings moved against A's on the same PRs">
        <FindingsDiff rows={run.diff} fixtures={run.fixtures} />
      </Card>

      <Card title="R2 fixtures" meta={`${run.fixtures.length} archived PRs`}>
        <FixturesTable fixtures={run.fixtures} running={live} />
      </Card>
    </section>
  );
}

function ArmSummary({ arm, run }: { arm: "A" | "B"; run: BacktestRun }) {
  const config = arm === "A" ? run.configA : run.configB;
  return (
    <div className={cn("bg-card px-4 py-2.5")}>
      <p className="flex items-center gap-1.5 text-[12.5px] font-medium">
        <ArmBadge arm={arm} />
        {config.label}
      </p>
      <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground" title={configSummary(config)}>
        {configSummary(config)}
      </p>
    </div>
  );
}

function Card({ title, meta, children }: { title?: string; meta?: string; children: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      {title ? (
        <header className="flex flex-wrap items-baseline gap-x-2 border-b border-border px-4 py-3">
          <h3 className="text-[13px] font-medium">{title}</h3>
          {meta ? <span className="text-[11.5px] text-muted-foreground">{meta}</span> : null}
        </header>
      ) : null}
      {children}
    </div>
  );
}
