import {
  compareArms,
  formatPointDelta,
  formatRelativeDelta,
  type ArmScore,
  type BacktestConfig,
} from "@/lib/use-quality-data";

/** `deepseek-v4.1-flash · high · prompts@2026.12`. */
export function configSummary(config: BacktestConfig): string {
  return `${config.model} · ${config.reasoning} · ${config.promptRevision}${config.pipeline === "staged" ? " · staged" : ""}`;
}

/** One sentence that answers "should we switch to B?" from F1, p50 latency and spend. */
export function headline(scoreA: ArmScore, scoreB: ArmScore): string {
  const f1 = formatPointDelta(scoreA.f1, scoreB.f1);
  const latency = formatRelativeDelta(scoreA.latencyP50Ms, scoreB.latencyP50Ms);
  const spend = formatRelativeDelta(scoreA.usd, scoreB.usd);
  const verdict = compareArms(scoreA.f1, scoreB.f1, "higher");
  const lead = verdict === "improved" ? "B is better" : verdict === "regressed" ? "B is worse" : "No quality change";
  return `${lead}: F1 ${f1}, p50 latency ${latency}, spend ${spend}.`;
}
