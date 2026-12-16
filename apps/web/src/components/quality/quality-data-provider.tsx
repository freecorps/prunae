import { useMutation, useQueryState } from "@freecorps/ember-react";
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
  type StartBacktestArgs,
} from "@/lib/use-quality-data";
import {
  createPreviewBacktests,
  createPreviewPeerRecall,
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

function LiveQualityData({ shard, children }: { shard: string; children: ReactNode }) {
  const backtestsState = useQueryState(QUALITY_REFS.listBacktests, {}, { shard });
  const peerState = useQueryState(QUALITY_REFS.listPeerRecall, {}, { shard });
  const start = useMutation(QUALITY_REFS.startBacktest, { shard });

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
    };
  }, [backtestsState, peerState, backtests, start]);

  return <QualityDataContext.Provider value={value}>{children}</QualityDataContext.Provider>;
}

function UnavailableQualityData({ children }: { children: ReactNode }) {
  const value = useMemo<QualityDataValue>(
    () => ({
      mode: "live",
      loading: false,
      error: null,
      backtests: [],
      peerRecall: null,
      fixtureLibrary: [],
      startBacktest: async () => ({ ok: false, error: "The Prunae API is not connected." }),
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

function PreviewQualityData({ children }: { children: ReactNode }) {
  const [base] = useState(() => {
    const now = Date.now();
    return { backtests: createPreviewBacktests(now), peerRecall: createPreviewPeerRecall(now) };
  });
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
    }),
    [backtests, base.peerRecall, fixtureLibrary],
  );

  return <QualityDataContext.Provider value={value}>{children}</QualityDataContext.Provider>;
}
