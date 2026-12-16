import type { LucideIcon } from "lucide-react";

export interface PlaceholderViewProps {
  title: string;
  description: string;
  icon: LucideIcon;
  /** Issue that fills this view in. */
  issue: string;
  points: readonly string[];
}

/** A calm, honest empty state for views that later issues fill in. */
export function PlaceholderView({ title, description, icon: Icon, issue, points }: PlaceholderViewProps) {
  return (
    <div className="space-y-6">
      <ViewHeader title={title} description={description} />
      <div className="rounded-xl border border-dashed border-border px-6 py-14">
        <div className="mx-auto flex max-w-md flex-col items-center gap-4 text-center">
          <span className="inline-flex size-10 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground">
            <Icon className="size-4.5" aria-hidden="true" />
          </span>
          <div className="space-y-1.5">
            <p className="text-[13px] font-medium">Coming in {issue}</p>
            <ul className="space-y-1 text-[13px] text-muted-foreground">
              {points.map((point) => (
                <li key={point}>{point}</li>
              ))}
            </ul>
          </div>
          <span className="rounded border border-border px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
            freecorps/prunae{issue}
          </span>
        </div>
      </div>
    </div>
  );
}

export function ViewHeader({ title, description }: { title: string; description: string }) {
  return (
    <div className="space-y-1">
      <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
      <p className="text-[13px] text-muted-foreground">{description}</p>
    </div>
  );
}
