import type { JSX } from "preact";
import { lineSegments, monotonePath } from "../../lib/line-segments";
import { read, type Reactive } from "../../lib/reactive";
import { cn } from "../../lib/utils";

export type SparklineProps = Omit<JSX.IntrinsicElements["svg"], "values" | "class" | "className"> & {
  values: Reactive<readonly (number | null)[]>;
  variant?: "line" | "area" | "bar" | "signed" | "status" | "range";
  curve?: "linear" | "smooth";
  "aria-label": string;
  class?: string;
  className?: string;
};

export function Sparkline({ values, variant = "line", curve = "linear", class: classes, className, ...props }: SparklineProps) {
  const samples = read(values);
  return (
    <svg data-slot="sparkline" role="img" viewBox="0 0 100 24" preserveAspectRatio="none" class={cn("h-6 w-24 max-w-full rtl:-scale-x-100", classes, className)} {...props}>
      <Marks samples={samples} variant={variant} curve={curve} />
    </svg>
  );
}

function Marks({ samples, variant, curve }: { samples: readonly (number | null)[]; variant: NonNullable<SparklineProps["variant"]>; curve: NonNullable<SparklineProps["curve"]> }) {
  let min = 0,
    max = 0;
  if (variant === "line" || variant === "range") {
    min = Infinity;
    max = -Infinity;
  }
  for (const value of samples) {
    if (value == null || !Number.isFinite(value)) continue;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  if (variant === "range") {
    if (!Number.isFinite(min)) return null;
    const current = samples.at(-1);
    return (
      <>
        <path d="M3 12H97" stroke="currentColor" stroke-width="3" opacity=".2" stroke-linecap="round" />
        {current != null && Number.isFinite(current) && <circle cx={min === max ? 50 : 3 + (94 * (current - min)) / (max - min)} cy="12" r="3" fill="currentColor" />}
      </>
    );
  }
  if (variant === "signed") {
    max = Math.max(Math.abs(min), max);
    min = -max;
  }
  const y = (value: number) => (max === min ? 12 : 22 - (20 * (value - min)) / (max - min));
  if (variant === "bar" || variant === "signed" || variant === "status") {
    const step = 100 / Math.max(1, samples.length);
    const base = y(0);
    return (
      <>
        {variant === "signed" && <path d="M0 12H100" stroke="currentColor" opacity=".3" vector-effect="non-scaling-stroke" />}
        {samples.map((v, i) => {
          const x = step * (i + 0.12);
          const width = step * 0.76;
          const status = variant === "status";
          if (v == null || !Number.isFinite(v))
            return status ? (
              <rect key={i} x={x} y="3" width={width} height="18" fill="none" stroke="var(--muted-foreground)" stroke-dasharray="2 2" vector-effect="non-scaling-stroke" />
            ) : null;
          const h = status ? (v > 0 ? 18 : 6) : Math.max(1, Math.abs(y(v) - base));
          return (
            <rect
              key={i}
              class="motion-safe:transition-[y,height,fill] motion-safe:duration-[var(--plot-duration,180ms)]"
              x={x}
              width={width}
              y={status ? 21 - h : v === 0 ? base - 0.5 : Math.min(base, y(v))}
              height={h}
              rx={Math.min(1, width / 2)}
              fill={v < 0 || (status && v === 0) ? "var(--chart-2, currentColor)" : "currentColor"}
            />
          );
        })}
      </>
    );
  }
  const runs = lineSegments(samples, (i) => (samples.length === 1 ? 50 : 2 + (96 * i) / (samples.length - 1)), y);
  return (
    <>
      {runs.map((run, i) => {
        const start = run[0]!;
        if (run.length === 1) return <circle key={i} cx={start.x} cy={start.y} r="1.75" fill="currentColor" />;
        if (curve === "smooth") {
          const d = monotonePath(run);
          return (
            <g key={i}>
              {variant === "area" && (
                <path data-area="" d={`${d}V${y(0)}H${start.x}Z`} fill="currentColor" fill-opacity="var(--plot-fill, .18)" />
              )}
              <path
                d={d}
                fill="none"
                stroke="currentColor"
                stroke-width="var(--plot-stroke, 2)"
                stroke-linecap="round"
                stroke-linejoin="round"
                vector-effect="non-scaling-stroke"
              />
            </g>
          );
        }
        const points = run.map((p) => p.x + "," + p.y).join(" ");
        return (
          <g key={i}>
            {variant === "area" && (
              <polygon points={start.x + "," + y(0) + " " + points + " " + run.at(-1)!.x + "," + y(0)} fill="currentColor" fill-opacity="var(--plot-fill, .18)" />
            )}
            <polyline
              points={points}
              fill="none"
              stroke="currentColor"
              stroke-width="var(--plot-stroke, 2)"
              stroke-linecap="round"
              stroke-linejoin="round"
              vector-effect="non-scaling-stroke"
            />
          </g>
        );
      })}
    </>
  );
}
