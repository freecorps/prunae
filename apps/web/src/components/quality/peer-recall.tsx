import { ArrowRight, Bot, GitCommitHorizontal, Lightbulb } from "lucide-react";
import { motion } from "motion/react";
import { formatAgo } from "@/components/reviews/format";
import { SeverityMark, Tag } from "@/components/reviews/review-badges";
import { Button } from "@/components/ui/button";
import { EASE_OUT } from "@/lib/motion";
import {
  formatRatio,
  overallPeerRecall,
  peerRecall,
  type PeerRecallReport,
  type PeerSourceRow,
} from "@/lib/use-quality-data";
import { InlineCode } from "@/components/common/inline-code";
import { cn } from "@/lib/utils";

const HEAD = "py-2 text-[11px] font-medium tracking-wide text-muted-foreground uppercase";

export interface PeerRecallPanelProps {
  report: PeerRecallReport;
  now: number;
  /** Opens the Rules view, where proposals are approved or rejected. */
  onOpenRules: () => void;
}

/**
 * Peer recall: of the issues other reviewers raised (and the bugs fixed after merge), how many Prunae also caught;
 * what only Prunae caught; and the positive rules mined from the misses.
 */
export function PeerRecallPanel({ report, now, onOpenRules }: PeerRecallPanelProps) {
  const overall = overallPeerRecall(report.sources);
  const issues = report.sources.reduce((sum, s) => sum + s.issues, 0);
  const recalled = report.sources.reduce((sum, s) => sum + s.recalledByPrunae, 0);
  const prunaeOnly = report.sources.filter((s) => s.kind === "bot").reduce((sum, s) => sum + s.prunaeOnly, 0);
  const pending = report.proposals.filter((p) => p.status === "pending");
  const gain = pending.reduce((sum, p) => sum + p.projectedRecallGain, 0);
  const sourceLabel = new Map(report.sources.map((s) => [s.id, s.label]));

  return (
    <div className="space-y-4">
      <section
        aria-label="Peer recall summary"
        className="grid gap-px overflow-hidden rounded-xl border border-border bg-border sm:grid-cols-3"
      >
        <Stat
          label="Peer recall"
          value={overall === null ? "—" : formatRatio(overall)}
          detail={`${recalled} of ${issues} issues raised elsewhere`}
          testId="stat-peer-recall"
        />
        <Stat
          label="Prunae-only catches"
          value={String(prunaeOnly)}
          detail="Confirmed issues no peer bot raised"
          testId="stat-prunae-only"
        />
        <Stat
          label="Rule proposals"
          value={String(pending.length)}
          detail={pending.length > 0 ? `+${formatRatio(gain)} projected recall` : "Nothing waiting"}
          testId="stat-proposals"
          accent={pending.length > 0}
        />
      </section>

      <section aria-label="Peer sources" className="overflow-hidden rounded-xl border border-border bg-card">
        <header className="flex items-center gap-2 border-b border-border px-4 py-3">
          <h2 className="text-[13px] font-medium">Prunae vs peers</h2>
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {report.windowLabel} · updated {formatAgo(report.generatedAt, now)}
          </span>
        </header>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-[12.5px]" aria-label="Peer recall by source">
            <thead>
              <tr className="border-b border-border">
                <th scope="col" className={cn(HEAD, "pl-4 text-left")}>
                  Source
                </th>
                <th scope="col" className={cn(HEAD, "text-right")}>
                  Issues
                </th>
                <th scope="col" className={cn(HEAD, "text-right")}>
                  Prunae caught
                </th>
                <th scope="col" className={cn(HEAD, "w-[30%] pl-6 text-left")}>
                  Recall
                </th>
                <th scope="col" className={cn(HEAD, "pr-4 text-right")}>
                  Prunae-only
                </th>
              </tr>
            </thead>
            <tbody>
              {report.sources.map((source) => (
                <SourceRow key={source.id} source={source} />
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <div className="grid gap-4 lg:grid-cols-2">
        <section aria-label="Recent misses" className="overflow-hidden rounded-xl border border-border bg-card">
          <header className="flex items-center gap-2 border-b border-border px-4 py-3">
            <h2 className="text-[13px] font-medium">Recent misses</h2>
            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">{report.misses.length}</span>
          </header>
          {report.misses.length === 0 ? (
            <p className="px-4 py-8 text-center text-[12.5px] text-muted-foreground">Nothing slipped past Prunae.</p>
          ) : (
            <ul className="m-0 list-none p-0">
              {report.misses.map((miss) => (
                <li key={miss.id} className="border-b border-border/60 px-4 py-2.5 last:border-0">
                  <div className="flex items-center gap-2 text-[11.5px] text-muted-foreground">
                    <SeverityMark severity={miss.severity} />
                    <span className="font-mono">
                      {miss.repoFullName.split("/")[1]}#{miss.prNumber}
                    </span>
                    <span className="min-w-0 truncate font-mono">
                      {miss.path}:{miss.line}
                    </span>
                    <span className="ml-auto shrink-0">{sourceLabel.get(miss.sourceId) ?? miss.sourceId}</span>
                  </div>
                  <p className="mt-1 text-[12.5px] leading-snug">
                    <InlineCode text={miss.summary} />
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section
          aria-label="Positive rule proposals"
          className="overflow-hidden rounded-xl border border-border bg-card"
        >
          <header className="flex items-center gap-2 border-b border-border px-4 py-3">
            <Lightbulb className="size-3.5 text-ember" aria-hidden="true" />
            <h2 className="text-[13px] font-medium">Positive rule proposals</h2>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="pressable ml-auto h-6 gap-1 px-2 text-[12px]"
              onClick={onOpenRules}
            >
              Review in Rules
              <ArrowRight className="size-3" aria-hidden="true" />
            </Button>
          </header>
          <ul className="m-0 list-none p-0">
            {report.proposals.map((proposal) => (
              <li key={proposal.id} className="border-b border-border/60 px-4 py-2.5 last:border-0">
                <p className="text-[12.5px] leading-snug">
                  <InlineCode text={proposal.rule} />
                </p>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-muted-foreground">
                  <Tag tone={proposal.status === "pending" ? "ember" : "muted"}>{proposal.status}</Tag>
                  {proposal.pathGlob ? <span>{proposal.pathGlob}</span> : null}
                  {proposal.repoFullName ? <span>· {proposal.repoFullName}</span> : null}
                  <span className="ml-auto font-mono text-[11px] text-muted-foreground tabular-nums">
                    {proposal.evidence} misses · +{formatRatio(proposal.projectedRecallGain)} recall
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}

function Stat({
  label,
  value,
  detail,
  testId,
  accent = false,
}: {
  label: string;
  value: string;
  detail: string;
  testId: string;
  accent?: boolean;
}) {
  return (
    <div className="bg-card px-4 py-3.5" data-testid={testId}>
      <p className="text-[12px] text-muted-foreground">{label}</p>
      <p className={cn("mt-1 font-mono text-xl tracking-tight tabular-nums", accent && "text-ember")}>{value}</p>
      <p className="mt-0.5 text-[11.5px] text-muted-foreground">{detail}</p>
    </div>
  );
}

function SourceRow({ source }: { source: PeerSourceRow }) {
  const recall = peerRecall(source);
  const Icon = source.kind === "bot" ? Bot : GitCommitHorizontal;
  return (
    <tr className="border-b border-border/60 last:border-0" data-source={source.id}>
      <th scope="row" className="py-2 pl-4 text-left font-normal">
        <span className="flex items-center gap-2">
          <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className={cn(source.kind === "bot" && "font-mono text-[12px]")}>{source.label}</span>
        </span>
      </th>
      <td className="py-2 text-right font-mono tabular-nums">{source.issues}</td>
      <td className="py-2 text-right font-mono tabular-nums">{source.recalledByPrunae}</td>
      <td className="py-2 pl-6" aria-label={recall === null ? "No issues" : `Recall ${formatRatio(recall, 0)}`}>
        <span className="flex items-center gap-2.5">
          <span aria-hidden="true" className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
            <motion.span
              className="absolute inset-0 origin-left rounded-full bg-ember"
              initial={{ scaleX: 0 }}
              animate={{ scaleX: recall ?? 0 }}
              transition={{ duration: 0.3, ease: EASE_OUT }}
            />
          </span>
          <span className="w-9 text-right font-mono text-[12px] tabular-nums">
            {recall === null ? "—" : formatRatio(recall, 0)}
          </span>
        </span>
      </td>
      <td className="py-2 pr-4 text-right font-mono tabular-nums text-muted-foreground">
        {source.kind === "bot" ? source.prunaeOnly : "—"}
      </td>
    </tr>
  );
}
