import type { JSX } from "preact";
import { cn } from "../../lib/utils";
import { read, type Reactive } from "../../lib/reactive";
import { ComparisonChart } from "./charts/comparison";
import { ChartSurface } from "./charts/options";
import { TrendChart } from "./charts/trends";

/** @deprecated Use the chart's empty state when a series has no observations. */
export function ChartPlaceholder({ class: classes, ...props }: JSX.IntrinsicElements["div"]) {
  return <div data-slot="chart-placeholder" aria-hidden="true" class={cn("h-44 w-full rounded-xl border border-dashed bg-muted/50", classes)} {...props} />;
}

export type ChartDatum = Record<string, string | number>;

export type ChartSeries<T extends ChartDatum> = { key: Extract<keyof T, string>; label?: string; color?: string };

export type ChartProps<T extends ChartDatum> = Omit<JSX.IntrinsicElements["figure"], "data" | "class" | "className"> & {
  class?: string;
  className?: string;
  data: Reactive<readonly T[]>;
  xKey: Extract<keyof T, string>;
  series: readonly ChartSeries<T>[];
  type?: "line" | "area" | "bar";
  height?: number;
  showLegend?: boolean;
  showGrid?: boolean;
};

/** Keep the original categorical API on the same plots as the gallery. */
export function Chart<T extends ChartDatum>({
  data,
  xKey,
  series,
  type = "line",
  height = 240,
  showLegend = true,
  showGrid = true,
  class: classes,
  className,
  ...props
}: ChartProps<T>) {
  const fields = series.map(({ key, label, color }) => ({ id: key, label: label ?? key, ...(color && { color }) }));
  const name = props["aria-label"];
  const label = (typeof name === "string" ? name : name?.value) ?? (fields.map((field) => field.label).join(", ") || "Data") + " chart";
  const source = read(data);
  const rows = (props.dir === "rtl" ? source.toReversed() : source).map((row, i) => ({
    id: String(i),
    time: i,
    label: String(row[xKey]),
    values: Object.fromEntries(series.map(({ key }) => [key, Number(row[key] ?? NaN)])),
  }));
  return (
    <figure data-slot="chart" class={cn("w-full min-w-0 [&_figure>svg]:aspect-[600/var(--chart-height)]", !showLegend && "[&_figcaption]:hidden", classes, className)} {...props}>
      <ChartSurface zoom={showLegend} style={`--chart-height:${height};--plot-grid:${showGrid ? 1 : 0}`}>
        {type === "bar" ? (
          <ComparisonChart label={label} data={rows} spec={{ mark: "grouped", series: fields }} />
        ) : (
          <TrendChart label={label} data={rows} layers={fields.map((field) => ({ ...field, mark: type }))} />
        )}
      </ChartSurface>
    </figure>
  );
}
