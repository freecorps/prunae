import { Flame } from "lucide-react";
import { cn } from "@/lib/utils";

/** The Prunae flame monogram: a warm ember glyph on a hairline tile. */
export function PrunaeMark({ className, size = "md" }: { className?: string; size?: "sm" | "md" | "lg" }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-md border border-ember/25 bg-ember-soft text-ember",
        size === "sm" && "size-5 [&_svg]:size-3",
        size === "md" && "size-6 [&_svg]:size-3.5",
        size === "lg" && "size-10 rounded-lg [&_svg]:size-5",
        className,
      )}
    >
      <Flame strokeWidth={2.25} />
    </span>
  );
}
