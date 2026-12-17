import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface PageHeaderProps {
  title: string;
  description?: ReactNode;
  /** Primary actions, aligned with the title row (not the description). */
  actions?: ReactNode;
  /** Quiet trailing facts under the actions (`5 repos · 3 auto-review`). */
  meta?: ReactNode;
  className?: string;
}

/**
 * The one header every page view uses: title, a single line of description, and actions that sit on the title's
 * row. Data-source state ("Preview" / "Live") lives only in the top bar, never here.
 */
export function PageHeader({ title, description, actions, meta, className }: PageHeaderProps) {
  return (
    <header className={cn("flex flex-wrap items-start gap-x-6 gap-y-3", className)}>
      <div className="min-w-0 flex-1 space-y-1">
        <h1 className="text-xl leading-7 font-semibold tracking-tight">{title}</h1>
        {description ? <p className="text-[13px] text-muted-foreground">{description}</p> : null}
      </div>
      {actions || meta ? (
        <div className="flex shrink-0 flex-col items-end gap-1.5">
          {actions ? <div className="flex h-7 items-center gap-2">{actions}</div> : null}
          {meta ? <div className="font-mono text-[11px] text-muted-foreground tabular-nums">{meta}</div> : null}
        </div>
      ) : null}
    </header>
  );
}
