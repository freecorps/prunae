import { useAction, useMutation, useQueryState } from "@freecorps/ember-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSession } from "@/lib/session";
import {
  QUALITY_REFS,
  QualityDataContext,
  toBacktestRun,
  type BacktestFixture,
  type BacktestRun,
  type QualityDataValue,
  type QualityOutcome,
  type ActionOutcome,
  type CorrectionRef,
  type RegressionActions,
  type RegressionReport,
  type StartBacktestArgs,
} from "@/lib/use-quality-data";
import {
  createPreviewBacktests,
  createPreviewPeerRecall,
  createPreviewRegressions,
  previewCorrection,
  previewFixtureLibrary,
  simulateBacktest,
  type SimulatedRun,
} from "./preview-quality";

/** Preview backtests score one fixture per tick, so a started run visibly progresses and then settles. */
export const PREVIEW_TICK_MS = 220;

/**
 * Picks the data source for the Quality Lab: live Ember subscriptions on the active org's shard when a live session
 * has a client, the preview workspace's simulator otherwise. Mounted inside the lazily loaded view, so none of this
 * reaches the entry chunk.
 */
export function QualityDataProvider({ children }: { children: ReactNode }) {
  const { session, client, activeOrg } = useSession();
  if (session?.mode === "live") {
    if (client && activeOrg) {
      return (
        <LiveQualityData key={activeOrg.shard} shard={activeOrg.shard}>
          {children}
        </LiveQualityData>
      );
    }
    return <UnavailableQualityData>{children}</UnavailableQualityData>;
  }
  return <PreviewQualityData key={activeOrg?.id ?? "preview"}>{children}</PreviewQualityData>;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return fallback;
}

/** Every fixture any run replayed, newest run first, one row per R2 key. */
function fixtureLibraryOf(runs: readonly BacktestRun[]): BacktestFixture[] {
  const byKey = new Map<string, BacktestFixture>();
  for (const run of runs) {
    for (const fixture of run.fixtures) {
      if (byKey.has(fixture.r2Key)) continue;
      const { a: _a, b: _b, ...bare } = fixture;
      byKey.set(fixture.r2Key, bare);
    }
  }
  return [...byKey.values()];
}

/* -------------------------------------------------------------------------------------------------------------------
 * Live
 * ----------------------------------------------------------------------------------------------------------------- */

/** An Ember call's Result as the panels take it: the value, or a message to show. */
async function outcome<T>(
  call: Promise<{ ok: true; value: T } | { ok: false; error: unknown }>,
): Promise<ActionOutcome<T>> {
  const result = await call;
  return result.ok
    ? { ok: true, value: result.value }
    : { ok: false, error: errorMessage(result.error, "The API did not answer. Try again.") };
}

function useLiveRegressions(shard: string) {
  const state = useQueryState(QUALITY_REFS.listRegressions, {}, { shard });
  const inspect = useAction(QUALITY_REFS.inspectCorrection, { shard });
  const record = useAction(QUALITY_REFS.recordRegression, { shard });
  const dismiss = useMutation(QUALITY_REFS.dismissCorrection, { shard });
  const archive = useMutation(QUALITY_REFS.archiveRegression, { shard });
  const remove = useMutation(QUALITY_REFS.removeRegression, { shard });
  const regressionActions = useMemo<RegressionActions>(
    () => ({
      inspect: (correction) => outcome(inspect.safe(correction)),
      record: (args) => outcome(record.safe(args)),
      dismiss: (correction) => outcome(dismiss.safe(correction)),
      setArchived: (memoryId, archived) => outcome(archive.safe({ memoryId, archived })),
      remove: (memoryId) => outcome(remove.safe({ memoryId })),
    }),
    [inspect, record, dismiss, archive, remove],
  );
  return {
    regressions: state.status === "success" ? state.data : null,
    regressionsError: state.status === "error" ? errorMessage(state.error, "Could not load regressions.") : null,
    regressionActions,
  };
}

function LiveQualityData({ shard, children }: { shard: string; children: ReactNode }) {
  const backtestsState = useQueryState(QUALITY_REFS.listBacktests, {}, { shard });
  const peerState = useQueryState(QUALITY_REFS.listPeerRecall, {}, { shard });
  const start = useMutation(QUALITY_REFS.startBacktest, { shard });
  const { regressions, regressionsError, regressionActions } = useLiveRegressions(shard);

  const backtests = useMemo(
    () =>
      backtestsState.status === "success"
        ? backtestsState.data.map(toBacktestRun).sort((a, b) => b.createdAt - a.createdAt)
        : [],
    [backtestsState],
  );

  const value = useMemo<QualityDataValue>(() => {
    const error =
      backtestsState.status === "error"
        ? errorMessage(backtestsState.error, "Could not load backtests.")
        : peerState.status === "error"
          ? errorMessage(peerState.error, "Could not load the peer-recall report.")
          : null;
    return {
      mode: "live",
      loading: backtestsState.status === "loading" || peerState.status === "loading",
      error,
      backtests,
      peerRecall: peerState.status === "success" ? peerState.data : null,
      fixtureLibrary: fixtureLibraryOf(backtests),
      startBacktest: async (args): Promise<QualityOutcome> => {
        const result = await start.safe(args);
        return result.ok
          ? { ok: true, runId: result.value }
          : { ok: false, error: errorMessage(result.error, "The API did not start the backtest.") };
      },
      regressions,
      regressionsError,
      regressionActions,
    };
  }, [backtestsState, peerState, backtests, start, regressions, regressionsError, regressionActions]);

  return <QualityDataContext.Provider value={value}>{children}</QualityDataContext.Provider>;
}

const NOT_CONNECTED = { ok: false, error: "The Prunae API is not connected." } as const;
const DISCONNECTED_REGRESSIONS: RegressionActions = {
  inspect: async () => NOT_CONNECTED,
  record: async () => NOT_CONNECTED,
  dismiss: async () => NOT_CONNECTED,
  setArchived: async () => NOT_CONNECTED,
  remove: async () => NOT_CONNECTED,
};

function UnavailableQualityData({ children }: { children: ReactNode }) {
  const value = useMemo<QualityDataValue>(
    () => ({
      mode: "live",
      loading: false,
      error: null,
      backtests: [],
      peerRecall: null,
      fixtureLibrary: [],
      startBacktest: async () => NOT_CONNECTED,
      regressions: null,
      regressionsError: NOT_CONNECTED.error,
      regressionActions: DISCONNECTED_REGRESSIONS,
    }),
    [],
  );
  return <QualityDataContext.Provider value={value}>{children}</QualityDataContext.Provider>;
}

/* -------------------------------------------------------------------------------------------------------------------
 * Preview
 * ----------------------------------------------------------------------------------------------------------------- */

interface ActiveSimulation {
  sim: SimulatedRun;
  done: number;
}

function usePreviewRegressions() {
  const [regressions, setRegressions] = useState<RegressionReport>(() => createPreviewRegressions(Date.now()));
  const actions = useMemo<RegressionActions>(() => {
    const done = { ok: true, value: null } as const;
    const isSame = (a: CorrectionRef, b: CorrectionRef) => a.reviewId === b.reviewId && a.fixSha === b.fixSha;
    const withoutCorrection = (report: RegressionReport, settled: CorrectionRef) =>
      report.corrections.filter((c) => !isSame(c, settled));
    return {
      inspect: async () => ({ ok: true, value: previewCorrection() }),
      record: async ({ reviewId, fixSha, condition, testPath, ...picked }) => {
        const id = `memory_${reviewId}_${fixSha}`;
        setRegressions((report) => {
          const correction = report.corrections.find((c) => isSame(c, { reviewId, fixSha }));
          const change = previewCorrection().changes.find(
            (c) => c.path === picked.path && c.change === picked.change && c.line === picked.line,
          );
          if (!correction || !change) return report;
          const { repoFullName, prNumber, fixKind } = correction;
          const memory = { id, repoFullName, prNumber, fixSha, fixKind, ...change, symbol: "Orders.charge", condition };
          return {
            ...report,
            corrections: withoutCorrection(report, correction),
            memories: [
              {
                ...memory,
                ...(testPath ? { testPath } : {}),
                checks: 0,
                alerts: 0,
                status: "active",
                createdAt: Date.now(),
              },
              ...report.memories,
            ],
          };
        });
        return { ok: true, value: id };
      },
      dismiss: async (correction) => {
        setRegressions((report) => ({ ...report, corrections: withoutCorrection(report, correction) }));
        return done;
      },
      setArchived: async (memoryId, archived) => {
        setRegressions((report) => ({
          ...report,
          memories: report.memories.map((m) =>
            m.id === memoryId ? { ...m, status: archived ? "archived" : "active" } : m,
          ),
        }));
        return done;
      },
      remove: async (memoryId) => {
        setRegressions((report) => ({ ...report, memories: report.memories.filter((m) => m.id !== memoryId) }));
        return done;
      },
    };
  }, []);
  return { regressions, actions };
}

function PreviewQualityData({ children }: { children: ReactNode }) {
  const [base] = useState(() => {
    const now = Date.now();
    return { backtests: createPreviewBacktests(now), peerRecall: createPreviewPeerRecall(now) };
  });
  const { regressions, actions: regressionActions } = usePreviewRegressions();
  const [started, setStarted] = useState<BacktestRun[]>([]);
  // Simulations in flight live in a ref: the interval advances them and publishes the runs in one state update.
  const active = useRef(new Map<string, ActiveSimulation>());
  const [running, setRunning] = useState(false);
  const counter = useRef(143);

  // One interval drives every running simulation; it stops as soon as none is left.
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => {
      const progressed = new Map<string, BacktestRun>();
      for (const [id, entry] of active.current) {
        entry.done += 1;
        const run = entry.sim.at(entry.done);
        progressed.set(id, run);
        if (run.status === "completed") active.current.delete(id);
      }
      setStarted((runs) => runs.map((run) => progressed.get(run.id) ?? run));
      if (active.current.size === 0) setRunning(false);
    }, PREVIEW_TICK_MS);
    return () => window.clearInterval(timer);
  }, [running]);

  const backtests = useMemo(() => [...started, ...base.backtests], [started, base.backtests]);
  const fixtureLibrary = useMemo(() => previewFixtureLibrary(), []);

  const value = useMemo<QualityDataValue>(
    () => ({
      mode: "preview",
      loading: false,
      error: null,
      backtests,
      peerRecall: base.peerRecall,
      fixtureLibrary,
      startBacktest: async (args: StartBacktestArgs): Promise<QualityOutcome> => {
        const number = counter.current++;
        const id = `bt_${String(number).padStart(4, "0")}`;
        const sim = simulateBacktest({
          id,
          name: `bt-${String(number).padStart(4, "0")}`,
          createdAt: Date.now(),
          configA: args.configA,
          configB: args.configB,
          fixtureKeys: args.fixtureKeys,
        });
        active.current.set(id, { sim, done: 0 });
        setStarted((runs) => [sim.at(0), ...runs]);
        setRunning(true);
        return { ok: true, runId: id };
      },
      regressions,
      regressionsError: null,
      regressionActions,
    }),
    [backtests, base.peerRecall, fixtureLibrary, regressions, regressionActions],
  );

  return <QualityDataContext.Provider value={value}>{children}</QualityDataContext.Provider>;
}
