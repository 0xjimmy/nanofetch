import type { ComponentChildren } from "preact";
import { plotFocus, plotOutline } from "./focus";
import { computed, useSignal, type Signal } from "@preact/signals";
import { AreaGradient } from "./gradient";
import { SeriesKey } from "./legend";
import { seriesColor } from "./style";
import { usePlotMotion } from "./motion";
import { nearest, scaledDomain, useChartViewport, type ChartViewport } from "./viewport";
import { useId, useLayoutEffect, useMemo, useRef } from "preact/hooks";
import { read, type Reactive } from "../../../lib/reactive";
import { lineSegments, monotonePath } from "../../../lib/line-segments";

export type PlotPoint = readonly [x: number, y: number | null];
export type PlotCandle = readonly [x: number, open: number, high: number, low: number, close: number];
type Domain = readonly [number, number];
type Format = (value: number) => string;
type LayerStyle = { id: string; color?: string; format?: Format };

/** Supply ordered, unique x values per layer. A null observation breaks a line or area. */
export type PlotLayer = LayerStyle &
  (
    | { mark: "candles" | "ohlc"; data: Reactive<readonly PlotCandle[]>; downColor?: string }
    | { mark: "line" | "area" | "bars"; data: Reactive<readonly PlotPoint[]>; step?: "before" | "after"; curve?: "linear" | "smooth"; markers?: boolean }
    | { mark: "rule"; value: Reactive<number>; editable?: false }
    | { mark: "rule"; value: Signal<number>; editable: true; step?: number }
  );

export type PlotPane = { id: string; layers: readonly PlotLayer[]; height?: number; domain?: Domain; format?: Format };

export type LayerPlotProps = {
  "aria-label": string;
  panes: readonly PlotPane[];
  /** Hide matching series without changing either scale. Rules remain available. */
  hidden?: Signal<readonly string[]>;
  /** A fixed horizontal domain prevents local pan and zoom. */
  domain?: Domain;
  viewport?: ChartViewport;
  /** Reveal samples through this x coordinate in a fixed domain. The complete series stays mounted. */
  revealTo?: Reactive<number>;
  /** Seek on press and drag inside the fixed domain. */
  onSeek?: (x: number) => void;
  formatX?: Format;
  /** Share a domain coordinate between plots. Null follows the latest observation. */
  cursor?: Signal<number | null>;
  pinned?: Reactive<boolean>;
  /** Use true for individual advances or specify the interval in milliseconds for a continuous feed. */
  live?: boolean | { interval: number };
};

const defaultWidth = 360;
const numberLabel = (v: number) => String(+v.toFixed(2));

function source(layer: PlotLayer) {
  return layer.mark === "rule" ? [] : read<readonly (PlotPoint | PlotCandle)[]>(layer.data);
}

function prepare(pane: PlotPane, domain: Domain | undefined, zoom: boolean, hidden: Signal<readonly string[]> | null) {
  let min = Infinity;
  let max = -Infinity;
  const layers = pane.layers.map((layer, i) => {
    const data = source(layer);
    const rows = domain ? data.filter(([x]) => x >= domain[0] && x <= domain[1]) : data;
    const readings = new Map<number, PlotPoint | PlotCandle>();
    const format = layer.format ?? pane.format ?? numberLabel;
    if (layer.mark === "bars" || (layer.mark === "area" && layer.step)) {
      min = Math.min(min, 0);
      max = Math.max(max, 0);
    }
    for (const row of zoom ? data : rows) {
      if (!row.every(Number.isFinite)) continue;
      min = Math.min(min, row.length === 5 ? row[3] : row[1]!);
      max = Math.max(max, row.length === 5 ? row[2] : row[1]!);
      readings.set(row[0], row);
    }
    const key = layer.mark === "rule" ? null : hidden;
    const display = key ? computed(() => (key.value.includes(layer.id) ? ("none" as const) : ("inline" as const))) : undefined;
    return { layer, display, key, rows: zoom && (layer.mark === "line" || layer.mark === "area") ? data : rows, readings, format, color: layer.color ?? seriesColor(i) };
  });
  const pad = min === max ? (min === 0 ? 1 : Math.max(Math.abs(min) * 0.01, 1e-6)) : (max - min) * 0.06;
  const zeroPinned = pane.layers.some((layer) => layer.mark === "bars" || (layer.mark === "area" && layer.step));
  const low = zeroPinned && min === 0 ? 0 : min - pad;
  const limits: Domain = min === Infinity ? [0, 1] : [low, max + pad];
  return { ...pane, layers, limits: pane.domain ?? limits };
}

type Prepared = ReturnType<typeof prepare>;
function Rule({ layer, color, y, limits, width }: { layer: Extract<PlotLayer, { mark: "rule" }>; color: string; y: (value: number) => number; limits: Domain; width: number }) {
  const position = useMemo(() => computed(() => y(read<number>(layer.value))), [layer.value, y]);
  return (
    <>
      <line x2={width} y1={position} y2={position} stroke={color} stroke-dasharray="5 3" stroke-width="1.5" />
      {layer.editable && (
        <g>
          <circle cx={width - 18} cy={position} r={5} stroke="var(--background)" stroke-width="2" fill={color} />
          <line
            x2={width}
            y1={position}
            y2={position}
            class="touch-none cursor-ns-resize"
            stroke="transparent"
            stroke-width="18"
            onPointerDown={(event) => {
              event.stopPropagation();
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              const target = event.currentTarget;
              if (!target.hasPointerCapture(event.pointerId)) return;
              event.stopPropagation();
              const rect = target.ownerSVGElement!.getBoundingClientRect();
              const [low, high] = limits;
              const value = high - ((high - low) * (event.clientY - rect.top - 8)) / (rect.height - 16);
              const step = layer.step ?? 1;
              const next = step > 0 ? low + Math.round((value - low) / step) * step : value;
              layer.value.value = Math.max(low, Math.min(high, next));
            }}
          />
        </g>
      )}
    </>
  );
}

function draw({ layer, rows, color }: Prepared["layers"][number], x: (v: number) => number, y: (v: number) => number, bottom: number, gradient: string) {
  if (layer.mark === "rule") return null;
  if (layer.mark === "line" || layer.mark === "area") {
    const runs = lineSegments(
      rows.map((row) => (Number.isFinite(row[0]) ? row[1] : null)),
      (i) => x(rows[i]![0]),
      y,
    );
    return runs.map((points) => {
      const first = points[0]!;
      if (points.length === 1) return <circle key={first.x} cx={first.x} cy={first.y} r="3" fill={color} />;
      const path =
        layer.curve === "smooth" && !layer.step
          ? monotonePath(points)
          : `M${first.x} ${first.y}` +
            points
              .slice(1)
              .map((p) => (layer.step === "after" ? `H${p.x}V${p.y}` : layer.step === "before" ? `V${p.y}H${p.x}` : `L${p.x} ${p.y}`))
              .join("");
      return (
        <g key={first.x}>
          {layer.mark === "area" && <path d={`${path}V${bottom}H${first.x}Z`} fill={`url(#${gradient})`} />}
          <path d={path} fill="none" stroke={color} stroke-width="var(--plot-stroke, 2)" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke" />
          {layer.markers && points.length <= 48 && points.map((p) => (
            <circle key={p.x} cx={p.x} cy={p.y} r="2.2" fill={color} stroke="var(--background)" stroke-width="1" vector-effect="non-scaling-stroke" />
          ))}
        </g>
      );
    });
  }
  const gaps: number[] = [];
  for (let i = 1; i < rows.length; i++) {
    const gap = x(rows[i]![0]) - x(rows[i - 1]![0]);
    if (gap > 0) gaps.push(gap);
  }
  gaps.sort((a, b) => a - b);
  const median = gaps.length ? gaps[Math.floor(gaps.length / 2)]! : 16;
  const half = Math.min(10, Math.max(1.25, median * 0.34));
  return rows.map((row) => {
    if (!row.every(Number.isFinite)) return null;
    const mid = x(row[0]);
    if (row.length === 2)
      return <rect key={row[0]} x={mid - half} width={2 * half} y={y(Math.max(0, row[1]!))} height={Math.abs(y(row[1]!) - y(0))} rx="var(--plot-radius, 4)" fill={color} />;
    if (layer.mark !== "candles" && layer.mark !== "ohlc") return null;
    const [, open, high, low, close] = row;
    const up = close >= open;
    const ink = up ? color : (layer.downColor ?? "var(--chart-3)");
    const stem = `M${mid} ${y(high)}V${y(low)}`;
    const bodyHeight = Math.abs(y(open) - y(close));
    return (
      <g key={row[0]} stroke={ink} stroke-width="1.25">
        {layer.mark === "ohlc" ? (
          <path d={`${stem}M${mid - half} ${y(open)}h${half}M${mid} ${y(close)}h${half}`} stroke-width="var(--plot-stroke, 2)" vector-effect="non-scaling-stroke" />
        ) : (
          <>
            <path d={stem} vector-effect="non-scaling-stroke" />
            <rect
              x={mid - half}
              width={half * 2}
              y={bodyHeight < 1.4 ? y(close) - 0.7 : y(Math.max(open, close))}
              height={Math.max(1.4, bodyHeight)}
              fill={ink}
              fill-opacity={up ? "0.9" : "0.9"}
              stroke="none"
              rx=".7"
            />
          </>
        )}
      </g>
    );
  });
}

function project(
  panes: readonly PlotPane[],
  all: number[],
  domain: Domain | undefined,
  formatX: Format,
  active: Signal<number | null>,
  padding: number,
  zoom: boolean,
  hidden: Signal<readonly string[]> | null,
  width: number,
  revealTo?: Reactive<number>,
) {
  const inner = width - 2 * padding;
  const plots = panes.map((pane) => prepare(pane, domain, zoom, hidden));
  const items = plots.flatMap((p) => p.layers);
  const xs = domain ? all.filter((x) => x >= domain[0] && x <= domain[1]) : all;
  const [start, end] = domain ?? [xs[0] ?? 0, xs.at(-1) ?? 0];
  const x = (v: number) => (start === end ? width / 2 : padding + (inner * (v - start)) / (end - start));
  const last = computed(() => (revealTo === undefined ? (xs.at(-1) ?? end) : (xs[nearest(xs, read(revealTo))] ?? end)));
  const selected = computed(() => Math.min(last.value, xs[nearest(xs, active.value ?? end)] ?? end));
  // A single clip edge can reverse direction without interpolating unrelated paths or bridging gaps.
  const clip = revealTo === undefined ? undefined : computed(() => `clip-path:inset(0 ${100 * (1 - x(last.value) / width)}% 0 0)`);
  const guide = computed(() => x(selected.value));
  const legends = items.map(({ layer, readings, color, format, display, key }, index) => {
    const value = computed(() => {
      if (display?.value === "none") return "";
      if (layer.mark === "rule") return format(read<number>(layer.value));
      const row = readings.get(selected.value);
      if (!row) return "—";
      return row.length === 5 ? `O ${format(row[1])} · H ${format(row[2])} · L ${format(row[3])} · C ${format(row[4])}` : format(row[1]!);
    });
    return { label: layer.id, color, value, index, key };
  });
  const time = computed(() => formatX(selected.value));
  const text = computed(() => [time.value, ...legends.filter((item) => item.value.value !== "").map((item) => `${item.label} ${item.value.value}`)].join(", "));
  return { plots, xs, start, end, x, selected, guide, legends, time, text, last, clip };
}

function PaneMarks({
  origin,
  start,
  end,
  live,
  children,
  clip,
  pane,
  x,
  y,
  bottom,
  width,
}: {
  origin: number;
  start: number;
  end: number;
  live: LayerPlotProps["live"];
  children: ComponentChildren;
  clip: ReturnType<typeof project>["clip"];
  pane: Prepared;
  x: (t: number) => number;
  y: (v: number) => number;
  bottom: number;
  width: number;
}) {
  // A pan moves the viewport, but only new source data should start a feed animation.
  const ref = usePlotMotion(origin, origin + (end - start), live ? (x(end) - x(start)) / width : 0, typeof live === "object" ? live.interval : undefined);
  const previous = useRef<{ start: number; end: number; pane: Prepared } | null>(null);
  const last = previous.current;
  // The previous window can still be a fraction of a frame short of its destination.
  // Carry its last leading segment as well as the samples leaving on this tick.
  const layers = useMemo(() => {
    if (
      !live ||
      !last ||
      last.start > start ||
      last.end <= start ||
      last.end - last.start !== end - start ||
      last.pane.limits[0] !== pane.limits[0] ||
      last.pane.limits[1] !== pane.limits[1]
    )
      return pane.layers;
    return pane.layers.map((series) => {
      if (!series.rows.length) return series;
      const prior = last.pane.layers.find((l) => l.layer.id === series.layer.id && l.layer.mark === series.layer.mark);
      if (!prior) return series;
      const from = Math.max(
        0,
        prior.rows.findLastIndex((row) => row[0] < last.start),
      );
      const outgoing = prior.rows.slice(from).filter((row) => row[0] < Math.min(start, series.rows[0]![0]));
      return outgoing.length ? { ...series, rows: [...outgoing, ...series.rows] } : series;
    });
  }, [pane, start, end, live]);
  // Publish only committed geometry to the next frame.
  useLayoutEffect(() => {
    previous.current = live ? { start, end, pane: { ...pane, layers } } : null;
  }, [pane, start, end, live, layers]);
  const id = useId();
  const marks = layers.map((series, i) => {
    if (series.layer.mark === "rule") return null;
    const gradient = id + "-" + i;
    return (
      <g key={series.layer.id} display={series.display}>
        {series.layer.mark === "area" && <AreaGradient id={gradient} color={series.color} />}
        {draw(series, x, y, bottom, gradient)}
      </g>
    );
  });
  return (
    <>
      <g data-plot-marks="" ref={ref}>
        {clip ? (
          <g data-chart-reveal="" style={clip} class="motion-safe:transition-[clip-path] duration-[var(--plot-duration,180ms)] ease-out in-[[role=slider]:active]:transition-none">
            {marks}
          </g>
        ) : (
          marks
        )}
        {children}
      </g>
      {pane.layers.map(({ layer, color }) => (layer.mark === "rule" ? <Rule key={layer.id} layer={layer} y={y} color={color} limits={pane.limits} width={width} /> : null))}
    </>
  );
}

function coordinates(panes: readonly PlotPane[]) {
  const keys = new Set<number>();
  for (const pane of panes) {
    for (const layer of pane.layers) {
      for (const [x] of source(layer)) if (Number.isFinite(x)) keys.add(x);
    }
  }
  return [...keys].sort((a, b) => a - b);
}

/** Panes share x in domain units. Pointer and keyboard reads only move the guide and reading. */
export function LayerPlot({ panes, hidden, domain, viewport, revealTo, onSeek, formatX = numberLabel, cursor, pinned = false, live = false, "aria-label": label }: LayerPlotProps) {
  const local = useSignal<number | null>(null);
  const active = cursor ?? local;
  const omitted = useSignal<readonly string[]>([]);
  const keys = hidden ?? (panes.some((p) => p.layers.filter((l) => l.mark !== "rule").length > 1) ? omitted : null);
  // A line meets the viewport edge. Bars, candles, and point markers need horizontal space.
  const padding = live && panes.every((p) => p.layers.every((l) => (l.mark === "line" || l.mark === "area" ? !l.markers : l.mark === "rule"))) ? 0 : 8;
  const plotWidth = useSignal(defaultWidth);
  const frame = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = frame.current;
    if (!node) return;
    const sync = () => {
      const next = Math.max(1, Math.round(node.getBoundingClientRect().width));
      if (next !== plotWidth.peek()) plotWidth.value = next;
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(node);
    return () => observer.disconnect();
  }, [plotWidth]);
  const width = plotWidth.value;
  const inner = width - 2 * padding;
  const all = useMemo(() => computed(() => coordinates(panes)), [panes]);
  const { range, bind, reset, zoomed, axis, xAxis, yAxis, yScale } = useChartViewport<HTMLDivElement>(domain ? [] : all.value, {
    viewport: domain ? undefined : viewport,
    follow: !!live,
    start: padding / width,
    end: 1 - padding / width,
    onInspect(fraction, event) {
      // Hit-test in the moving coordinate system during playback.
      const marks = live && event.currentTarget.querySelector<SVGGElement>("[data-plot-marks]");
      const matrix = marks && marks.getScreenCTM();
      const position = matrix ? (new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse()).x - padding) / inner : fraction;
      const value = start + position * (end - start);
      if (domain && onSeek && event.buttons & 1) {
        if (event.type === "pointerdown") event.currentTarget.setPointerCapture(event.pointerId);
        active.value = null;
        onSeek(value);
      } else if (!read(pinned)) active.value = xs[nearest(xs, value)]!;
    },
  });
  const visible = domain ?? range ?? undefined;
  const view = useMemo(
    () => computed(() => project(panes, all.value, visible, formatX, active, padding, !!range, keys, width, domain ? revealTo : undefined)),
    [panes, all, visible, formatX, active, padding, range, keys, width, domain, revealTo],
  );
  const { plots, xs, start, end, x, selected, guide, legends, time, text, last, clip } = view.value;
  const horizontal = xAxis ? axis(label + " horizontal scale") : undefined;
  if (!xs.length)
    return (
      <p class="text-sm text-muted-foreground">
        No observations{" "}
        {range && all.value.length > 1 && (
          <button type="button" class="underline" onClick={reset}>
            Reset zoom
          </button>
        )}
      </p>
    );
  return (
    <div data-slot="layer-plot" class="grid min-w-0 grid-cols-1 gap-2 text-xs tabular-nums">
      <div class="flex flex-wrap items-center gap-1">
        <div data-chart-reading class="flex flex-wrap items-center gap-x-3 gap-y-1">
          <strong>{time}</strong>
          {legends.map((item) => (
            <SeriesKey key={item.index} id={item.label} label={item.label} hidden={item.key} color={item.color}>
              {item.value}
            </SeriesKey>
          ))}
        </div>
        {zoomed && (
          <button type="button" class="ms-auto rounded-sm px-1 text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring" onClick={reset}>
            Reset zoom
          </button>
        )}
      </div>
      <div
        role="slider"
        aria-label={label}
        aria-valuemin={xs[0]}
        aria-valuemax={last}
        aria-valuenow={selected}
        aria-valuetext={text}
        tabIndex={0}
        dir="ltr"
        {...plotFocus}
        ref={frame}
        class={"col-start-1 row-start-2 ml-9 grid touch-pan-y cursor-crosshair gap-2 rounded-sm " + plotOutline}
        {...bind}
        onPointerLeave={(event) => {
          if (event.pointerType !== "touch" && !cursor && !read(pinned) && !event.currentTarget.matches(":focus-visible:not([data-pointer-focus])")) local.value = null;
        }}
        onBlur={() => {
          if (!cursor && !read(pinned)) local.value = null;
        }}
        onKeyDown={(event) => {
          bind.onKeyDown(event);
          if (event.defaultPrevented) return;
          const i = nearest(xs, selected.peek());
          const next = { ArrowLeft: i - 1, ArrowDown: i - 1, ArrowRight: i + 1, ArrowUp: i + 1, Home: 0, End: xs.length - 1, Escape: -1 }[event.key];
          if (next === undefined) return;
          event.preventDefault();
          active.value = event.key === "Escape" ? null : xs[Math.max(0, Math.min(xs.length - 1, next))]!;
        }}
      >
        {plots.map((pane) => {
          const scale = yScale(pane.id);
          const limits = scaledDomain(pane.limits, scale);
          const [low, high] = limits;
          const height = pane.height ?? 148;
          const bottom = height - 8;
          const y = (v: number) => (high === low ? height / 2 : bottom - ((v - low) / (high - low)) * (height - 16));

          return (
            <div key={pane.id} data-pane={pane.id} class="relative">
              <svg aria-hidden="true" class="w-full" height={height} viewBox={`0 0 ${width} ${height}`}>
                <g stroke="var(--border)" stroke-dasharray="3 3" opacity="var(--plot-grid, 1)">
                  {[8, height / 2, bottom].map((h) => (
                    <line key={h} y1={h} y2={h} x2={width} />
                  ))}
                </g>
                <PaneMarks
                  origin={all.value[0] ?? start}
                  clip={clip}
                  start={start}
                  end={end}
                  live={live}
                  pane={scale === 1 ? pane : { ...pane, limits }}
                  x={x}
                  y={y}
                  bottom={bottom}
                  width={width}
                >
                  <line data-chart-guide="" x1={guide} x2={guide} y2={height} pointer-events="none" stroke="var(--muted-foreground)" stroke-dasharray="3 3" />
                  {pane.layers.map(({ layer, readings, color, display }) => {
                    if (layer.mark !== "line" && layer.mark !== "area") return null;
                    const cy = computed(() => {
                      const v = readings.get(selected.value)?.[1];
                      return v == null ? -10 : y(v);
                    });
                    return (
                      <circle
                        key={layer.id}
                        display={display}
                        pointer-events="none"
                        data-chart-guide=""
                        cx={guide}
                        cy={cy}
                        r="3.5"
                        fill={color}
                        stroke="var(--background)"
                        stroke-width="1.5"
                      />
                    );
                  })}
                </PaneMarks>
              </svg>
            </div>
          );
        })}
      </div>
      {/* Keep the scale controls outside the inspection slider's accessibility tree. */}
      <div dir="ltr" class="col-start-1 row-start-2 grid w-9 [justify-self:left] gap-2 text-[11px] text-muted-foreground">
        {plots.map((pane) => {
          const [low, high] = scaledDomain(pane.limits, yScale(pane.id));
          const format = pane.format ?? numberLabel;
          const control = yAxis ? axis(label + " · " + pane.id + " vertical scale", pane.id) : undefined;
          return (
            <div key={pane.id} {...control} class={"flex flex-col items-end justify-between pr-1 " + (control?.class ?? "")} style={{ height: pane.height ?? 148 }}>
              <span>{format(high)}</span>
              <span>{format(low)}</span>
            </div>
          );
        })}
      </div>
      <div dir="ltr" class="ml-9 text-[11px] text-muted-foreground">
        <div {...horizontal} class={"flex items-center justify-between " + (horizontal ? "min-h-6 " + horizontal.class : "")}>
          <span>{formatX(start)}</span>
          <span>{formatX(end)}</span>
        </div>
      </div>
    </div>
  );
}
