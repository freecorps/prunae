import { Check, X } from "lucide-react";
import { motion } from "motion/react";
import { Button } from "@/components/ui/button";
import { EASE_OUT } from "@/lib/motion";
import { cn } from "@/lib/utils";

export interface SetupStepState {
  id: string;
  label: string;
  done: boolean;
}

/** One line above the KPIs while setup is partial: step pips, what's next, Continue and dismiss. */
export function SetupBanner({
  steps,
  onContinue,
  onDismiss,
}: {
  steps: readonly SetupStepState[];
  onContinue: () => void;
  onDismiss: () => void;
}) {
  const doneCount = steps.filter((s) => s.done).length;
  const next = steps.find((s) => !s.done);
  return (
    <motion.section
      aria-label="Setup progress"
      initial={{ opacity: 0, y: -4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2, ease: EASE_OUT }}
      className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-ember/25 bg-ember-soft py-2 pr-2 pl-3.5"
    >
      <ol className="flex items-center gap-1" aria-label="Setup steps">
        {steps.map((step) => (
          <li
            key={step.id}
            title={`${step.label}${step.done ? " · done" : ""}`}
            className={cn(
              "inline-flex size-4 items-center justify-center rounded-full border",
              step.done ? "border-ember bg-ember text-background" : "border-ember/40",
            )}
          >
            {step.done ? <Check className="size-2.5" strokeWidth={3} aria-hidden="true" /> : null}
            <span className="sr-only">
              {step.label}: {step.done ? "done" : "to do"}
            </span>
          </li>
        ))}
      </ol>
      <p className="min-w-0 flex-1 text-[13px]">
        <span className="font-mono text-[11.5px] text-muted-foreground tabular-nums">
          {doneCount}/{steps.length}
        </span>{" "}
        Finish setting up Prunae
        {next ? <span className="text-muted-foreground max-sm:hidden"> · next: {next.label}</span> : null}
      </p>
      <div className="flex items-center gap-1">
        <Button type="button" size="sm" className="pressable h-7 text-[12px]" onClick={onContinue}>
          Continue<span className="max-sm:hidden"> setup</span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="pressable size-7 text-muted-foreground"
          aria-label="Dismiss setup reminder"
          onClick={onDismiss}
        >
          <X />
        </Button>
      </div>
    </motion.section>
  );
}
