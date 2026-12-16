import { motion } from "motion/react";
import { useState, type KeyboardEvent, type ReactNode } from "react";
import { INSTANT, PILL_SPRING, type InputSource } from "@/lib/motion";
import { cn } from "@/lib/utils";

export interface SegmentOption<T extends string> {
  id: T;
  label: ReactNode;
  /** Plain-text accessible name, for icon-only or rich labels. */
  name?: string;
  count?: number;
  icon?: ReactNode;
}

export interface SegmentedControlProps<T extends string> {
  /** Accessible name of the group (`legend`). */
  label: string;
  options: readonly SegmentOption<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Unique per page: the shared indicator's `layoutId`. */
  layoutId: string;
  /**
   * `bar`: free-standing chips (filters). `track`: chips inside a bordered track (toggles). `underline`: tabs that
   * sit on a hairline, with a 2px indicator under the active one (page and detail tabs).
   */
  variant?: "bar" | "track" | "underline";
  className?: string;
}

/**
 * Chips with one shared indicator (`layoutId`, critically damped 220ms spring) that glides on click and snaps on
 * ←/→, so keyboard switching never waits on motion. Roving focus: only the active chip is in the tab order.
 */
export function SegmentedControl<T extends string>({
  label,
  options,
  value,
  onChange,
  layoutId,
  variant = "bar",
  className,
}: SegmentedControlProps<T>) {
  const [source, setSource] = useState<InputSource>("pointer");

  const select = (id: T, from: InputSource) => {
    setSource(from);
    onChange(id);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const index = options.findIndex((o) => o.id === value);
    const step = event.key === "ArrowRight" ? 1 : -1;
    const next = options[(index + step + options.length) % options.length];
    if (!next) return;
    select(next.id, "keyboard");
    event.currentTarget.parentElement?.querySelector<HTMLElement>(`[data-segment="${next.id}"]`)?.focus();
  };

  return (
    <fieldset
      className={cn(
        "m-0 flex min-w-0 flex-wrap items-center gap-0.5 border-0 p-0",
        variant === "track" && "rounded-lg border border-solid border-border bg-muted/40 p-0.5",
        variant === "underline" && "flex-nowrap gap-5 border-b border-solid border-border",
        className,
      )}
    >
      <legend className="sr-only">{label}</legend>
      {options.map((option) => {
        const active = option.id === value;
        return (
          <button
            key={option.id}
            type="button"
            data-segment={option.id}
            aria-pressed={active}
            aria-label={option.name}
            tabIndex={active ? 0 : -1}
            onKeyDown={onKeyDown}
            onClick={() => select(option.id, "pointer")}
            className={cn(
              "pressable relative inline-flex items-center gap-1.5 rounded-md text-[12px] outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring/50 [&_svg]:size-3.5",
              variant === "track" ? "h-6 px-2" : variant === "underline" ? "h-9 rounded-none px-0" : "h-7 px-2.5",
              active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {active ? (
              <motion.span
                layoutId={layoutId}
                aria-hidden="true"
                className={cn(
                  variant === "underline"
                    ? "absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-foreground"
                    : "absolute inset-0 rounded-md border border-border",
                  variant === "track" && "bg-background shadow-xs",
                  variant === "bar" && "bg-accent",
                )}
                transition={source === "keyboard" ? INSTANT : PILL_SPRING}
              />
            ) : null}
            {option.icon ? <span className="relative inline-flex">{option.icon}</span> : null}
            <span className="relative">{option.label}</span>
            {option.count !== undefined ? (
              <span className="relative font-mono text-[11px] text-muted-foreground tabular-nums">{option.count}</span>
            ) : null}
          </button>
        );
      })}
    </fieldset>
  );
}
