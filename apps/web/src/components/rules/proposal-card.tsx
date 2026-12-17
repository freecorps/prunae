import { Check, Pencil, X } from "lucide-react";
import { motion } from "motion/react";
import type { Ref } from "react";
import { formatAgo } from "@/components/reviews/format";
import { Button } from "@/components/ui/button";
import { EASE_OUT } from "@/lib/motion";
import type { RuleRow } from "@/lib/use-rules-data";
import { PathGlobChip, RuleText, SourceBadge } from "./rule-badges";

export interface ProposalCardProps {
  rule: RuleRow;
  now: number;
  busy: boolean;
  onApprove: () => void;
  onEdit: () => void;
  onReject: () => void;
  /** `AnimatePresence mode="popLayout"` measures the exiting card through it. */
  ref?: Ref<HTMLLIElement>;
}

/**
 * A rule proposal waiting for a human. Approving or rejecting removes it from the queue: it fades and settles a few
 * pixels (exit faster than enter), while the cards below slide up into its place (`layout`, transform-only FLIP).
 */
export function ProposalCard({ rule, now, busy, onApprove, onEdit, onReject, ref }: ProposalCardProps) {
  return (
    <motion.li
      ref={ref}
      layout="position"
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0, transition: { duration: 0.2, ease: EASE_OUT } }}
      exit={{ opacity: 0, scale: 0.98, transition: { duration: 0.14, ease: EASE_OUT } }}
      transition={{ layout: { duration: 0.22, ease: EASE_OUT } }}
      aria-label={`Proposal: ${rule.rule}`}
      className="rounded-xl border border-border bg-card"
    >
      <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:gap-6">
        <div className="min-w-0 flex-1 space-y-1.5">
          <p className="flex gap-2.5 text-[13.5px] leading-relaxed text-foreground">
            <span aria-hidden="true" className="mt-[9px] size-1.5 shrink-0 rounded-full bg-ember" />
            <span className="min-w-0">
              <RuleText text={rule.rule} />
            </span>
          </p>
          {rule.rationale ? (
            <p className="pl-4 text-[12.5px] text-muted-foreground">
              <RuleText text={rule.rationale} />
            </p>
          ) : null}
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 pl-4 text-muted-foreground">
            <SourceBadge source={rule.source} plain />
            <Sep />
            <PathGlobChip glob={rule.pathGlob} plain />
            {rule.repoFullName ? (
              <>
                <Sep />
                <span className="font-mono text-[11px]">{rule.repoFullName}</span>
              </>
            ) : null}
            {rule.origin ? (
              <>
                <Sep />
                <span className="font-mono text-[11px]">{rule.origin}</span>
              </>
            ) : null}
            <Sep />
            <span className="font-mono text-[11px] tabular-nums">{formatAgo(rule.createdAt, now)}</span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 pl-4 sm:pl-0">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="pressable h-7 px-2 text-[12px] text-muted-foreground hover:text-destructive"
            disabled={busy}
            onClick={onReject}
            aria-label={`Reject proposal: ${rule.rule}`}
          >
            <X className="size-3.5" aria-hidden="true" />
            Reject
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="pressable h-7 px-2 text-[12px]"
            disabled={busy}
            onClick={onEdit}
            aria-label={`Edit proposal: ${rule.rule}`}
          >
            <Pencil className="size-3.5" aria-hidden="true" />
            Edit
          </Button>
          <Button
            type="button"
            size="sm"
            className="pressable h-7 px-2.5 text-[12px]"
            disabled={busy}
            onClick={onApprove}
            aria-label={`Approve proposal: ${rule.rule}`}
          >
            <Check className="size-3.5" aria-hidden="true" />
            Approve
          </Button>
        </div>
      </div>
    </motion.li>
  );
}

function Sep() {
  return (
    <span aria-hidden="true" className="text-muted-foreground/50">
      ·
    </span>
  );
}
