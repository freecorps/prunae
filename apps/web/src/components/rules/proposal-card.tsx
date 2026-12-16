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
      <div className="flex flex-col gap-3 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-ember" />
            <SourceBadge source={rule.source} />
            <PathGlobChip glob={rule.pathGlob} />
            {rule.repoFullName ? (
              <span className="font-mono text-[11px] text-muted-foreground">{rule.repoFullName}</span>
            ) : null}
            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
              {rule.origin ? `· ${rule.origin}` : ""} · {formatAgo(rule.createdAt, now)}
            </span>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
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
        <div className="space-y-1.5">
          <p className="text-[13.5px] leading-relaxed text-foreground">
            <RuleText text={rule.rule} />
          </p>
          {rule.rationale ? (
            <p className="text-[12.5px] text-muted-foreground">
              <RuleText text={rule.rationale} />
            </p>
          ) : null}
        </div>
      </div>
    </motion.li>
  );
}
