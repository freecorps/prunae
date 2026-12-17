import { useId } from "react";
import { cn } from "@/lib/utils";

/**
 * A 14-day trend as a tiny inline SVG: the previous week muted, the current week in ember, a dot on today. Days
 * without a value (`null`) carry the last known value so the line never drops to zero for "no data".
 */
export function Sparkline({
  values,
  split = Math.floor(values.length / 2),
  className,
  label,
}: {
  values: readonly (number | null)[];
  /** Index where the current window starts. */
  split?: number;
  className?: string;
  label: string;
}) {
  const gradientId = useId();
  const filled: number[] = [];
  let last: number | null = values.find((v) => v !== null) ?? null;
  for (const value of values) {
    if (value !== null) last = value;
    filled.push(last ?? 0);
  }
  if (filled.length < 2) return <div className={cn("h-7", className)} aria-hidden="true" />;

  const width = 100;
  const height = 28;
  const pad = 3;
  const min = Math.min(...filled);
  const max = Math.max(...filled);
  const range = max - min || 1;
  const x = (index: number) => (index / (filled.length - 1)) * width;
  const y = (value: number) => pad + (1 - (value - min) / range) * (height - pad * 2);
  const points = filled.map((value, index) => [x(index), y(value)] as const);
  const path = (from: number, to: number) =>
    points
      .slice(from, to + 1)
      .map(([px, py], index) => `${index === 0 ? "M" : "L"}${px.toFixed(2)} ${py.toFixed(2)}`)
      .join(" ");
  const tail = points[points.length - 1] ?? [width, height / 2];
  const current = path(split - 1 < 0 ? 0 : split - 1, points.length - 1);
  const area = `${current} L${width} ${height} L${x(Math.max(0, split - 1)).toFixed(2)} ${height} Z`;

  return (
    <div className={cn("relative h-7 w-full", className)}>
      <span className="sr-only">{label}</span>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        className="absolute inset-0 size-full overflow-visible"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" style={{ stopColor: "var(--ember)" }} stopOpacity="0.18" />
            <stop offset="100%" style={{ stopColor: "var(--ember)" }} stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={area} fill={`url(#${gradientId})`} />
        <path
          d={path(0, Math.max(0, split - 1))}
          fill="none"
          className="stroke-muted-foreground/45"
          strokeWidth="1.25"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d={current}
          fill="none"
          className="stroke-ember"
          strokeWidth="1.5"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      {/* The dot lives outside the stretched SVG so it stays round. */}
      <span
        aria-hidden="true"
        className="absolute size-[5px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-ember ring-2 ring-card"
        style={{ left: `${(tail[0] / width) * 100}%`, top: `${(tail[1] / height) * 100}%` }}
      />
    </div>
  );
}
