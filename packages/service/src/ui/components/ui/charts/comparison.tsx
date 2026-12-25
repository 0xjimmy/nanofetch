import { markMotion as motion, grid, ink, muted, paper, radius, stroke, seriesColor as color } from "./style";
import { SeriesKey } from "./legend";
import { useMemo } from "preact/hooks";
import { plotFocus, plotOutline } from "./focus";
import { computed, useSignal, type ReadonlySignal, type Signal } from "@preact/signals";
import { read, type Reactive } from "../../../lib/reactive";
import { useMarkSelection } from "./mark-selection";
import { useChartOptions } from "./options";

export type ComparisonRow = { id: string; label: string; values: Readonly<Record<string, number>> };
type Field = { id: string; label: string; color?: string };
export type ComparisonSpec =
  | { mark: "columns" | "ranked"; series: readonly [Field] }
  | { mark: "grouped" | "stacked"; series: readonly Field[] }
  | { mark: "slope" | "dumbbell"; series: readonly [Field, Field] };
export type ComparisonChartProps = {
  label: string;
  data: Reactive<readonly ComparisonRow[]>;
  spec: ComparisonSpec;
  cursor?: Signal<string | null>;
  /** Grouped and stacked series IDs to omit from the bars and readings. */
  hidden?: Signal<readonly string[]>;
};

const tick = new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 3 });
const top = 16,
  bottom = 146;

function segments(row: ComparisonRow, spec: ComparisonSpec, hidden: readonly string[]) {
  let positive = 0,
    negative = 0;
  const marks = spec.series.flatMap((field, i) => {
    if (hidden.includes(field.id)) return [];
    const amount = row.values[field.id]!;
    const start = spec.mark === "stacked" ? (amount < 0 ? negative : positive) : 0;
    const end = start + amount;
    if (amount < 0) negative = end;
    else positive = end;
    return { field, amount, start, end, fill: field.color ?? color(i) };
  });
  return { row, marks };
}
type Entry = ReturnType<typeof segments>;

export function ComparisonChart({ label, data, spec, cursor, hidden }: ComparisonChartProps) {
  const options = useChartOptions();
  const inspect = useMarkSelection(null, cursor);
  const local = useSignal<readonly string[]>([]);

  const legend = (spec.mark === "grouped" || spec.mark === "stacked") && spec.series.length > 1 ? (hidden ?? local) : null;
  const omitted = legend?.value ?? [];
  const rows = read(data);
  const { pin } = inspect;
  const pins = useMemo(() => new Map(rows.map(({ id }) => [id, computed(() => pin.value === id)])), [rows, pin]);
  const entries = rows.filter((row) => spec.series.every((field) => Number.isFinite(row.values[field.id]))).map((row) => segments(row, spec, omitted));
  if (!entries.length || !spec.series.length) return <p class="text-sm text-muted-foreground">{label} · No observations</p>;
  const ranked = spec.mark === "ranked",
    slope = spec.mark === "slope";
  if (ranked) entries.sort((a, b) => b.marks[0]!.amount - a.marks[0]!.amount);
  const horizontal = ranked || spec.mark === "dumbbell";
  const values = entries.flatMap((entry) => entry.marks.map((m) => m.end));
  if (!slope && spec.mark !== "dumbbell") values.push(0);
  let min = Math.min(...values),
    max = Math.max(...values);
  if (max === min) {
    min--;
    max++;
  }
  const scale = (v: number) => (v - min) / (max - min);
  const y = (v: number) => bottom - scale(v) * (bottom - top);
  const x = (v: number) => 88 + scale(v) * 230;
  const width = 312 / entries.length,
    height = 160 / entries.length;
  const ticks = [min, (min + max) / 2, max];
  if (scale(0) > 0.15 && scale(0) < 0.85) ticks[1] = 0;
  return (
    <figure onKeyDown={inspect.escape} aria-label={label} data-slot="comparison-chart" class="w-full text-xs tabular-nums">
      <svg {...inspect.marks} class="w-full" viewBox="0 0 360 176" direction="ltr" role="group" aria-label={label} font-size="13" fill={muted}>
        {slope
          ? spec.series.map((field, i) => (
              <text key={field.id} x={i ? 357 : 3} y="170" text-anchor={i ? "end" : "start"}>
                {field.label}
              </text>
            ))
          : horizontal
            ? ticks.map((v) => (
                <g key={v}>
                  <line x1={x(v)} x2={x(v)} y1="2" y2="154" stroke={grid} stroke-dasharray="3 4" opacity="var(--plot-grid, 1)" />
                  <text x={x(v)} y="173" text-anchor="middle">
                    {tick.format(v)}
                  </text>
                </g>
              ))
            : ticks.map((v) => (
                <g key={v}>
                  <line x1="40" x2="352" y1={y(v)} y2={y(v)} stroke={grid} stroke-dasharray="3 4" opacity="var(--plot-grid, 1)" />
                  <text x="34" y={y(v) + 4} text-anchor="end">
                    {tick.format(v)}
                  </text>
                </g>
              ))}
        {entries.map(({ row, marks }, i) => {
          const reading = [row.label, ...marks.map((m) => m.field.label + " " + m.amount)].join(", ");
          const pressed = pins.get(row.id)!;
          const first = marks[0]!,
            second = marks[1]!;

          return (
            <g
              key={row.id}
              data-hover={options.hover || undefined}
              data-chart-mark={row.id}
              onFocus={(event) => {
                if (event.currentTarget.matches(":focus-visible")) inspect.preview.value = row.id;
              }}
              onBlur={inspect.leave}
              onKeyDown={(event) => {
                if (event.key.startsWith("Arrow")) {
                  event.preventDefault();
                  const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
                  const next = forward ? event.currentTarget.nextElementSibling : event.currentTarget.previousElementSibling;
                  if (next instanceof SVGGElement && next.hasAttribute("tabindex")) next.focus();
                } else if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  inspect.toggle(row.id);
                }
              }}
              tabIndex={0}
              role={inspect.selection ? "button" : "img"}
              aria-pressed={inspect.selection ? pressed : undefined}
              data-pinned={inspect.outline && inspect.selection ? pressed : undefined}
              aria-label={reading}
              {...plotFocus}
              class={"data-[pinned=true]:[&_rect]:stroke-foreground data-[pinned=true]:[&_circle]:stroke-foreground data-hover:hover:opacity-75 " + plotOutline}
            >
              <desc>{reading}</desc>
              {slope ? (
                <>
                  <path class={motion} d={`M85 ${y(first.end)}L275 ${y(second.end)}`} stroke={color(i)} stroke-width={stroke} />
                  {marks.map((mark, j) => (
                    <g key={mark.field.id} class={motion} transform={`translate(0 ${y(mark.end)})`}>
                      <circle cx={j ? 275 : 85} cy="0" r="4.5" fill={color(i)} />
                      <text x={j ? 286 : 74} y="4" text-anchor={j ? "start" : "end"} fill={ink}>
                        {j ? `${mark.end} ${row.label}` : `${row.label} ${mark.end}`}
                      </text>
                    </g>
                  ))}
                </>
              ) : horizontal ? (
                <g class={motion} transform={`translate(0 ${height * (i + 0.5)})`}>
                  <text x="2" y="4" fill={ink}>
                    {row.label}
                  </text>
                  {ranked ? (
                    <>
                      <rect
                        class={motion}
                        x={Math.min(x(0), x(first.end))}
                        y={-height * 0.27}
                        height={height * 0.54}
                        width={Math.abs(x(0) - x(first.end))}
                        fill={first.fill}
                        rx={radius}
                      />
                      <text x="358" y="4" text-anchor="end">
                        {tick.format(first.end)}
                      </text>
                    </>
                  ) : (
                    <>
                      <path class={motion} d={`M${x(first.end)} 0H${x(second.end)}`} stroke={muted} stroke-width={stroke} />
                      {marks.map((m) => (
                        <circle class={motion} key={m.field.id} cx={x(m.end)} cy="0" r="5.5" fill={m.fill} stroke={paper} stroke-width="1.5" />
                      ))}
                    </>
                  )}
                </g>
              ) : (
                <Columns entry={{ row, marks }} position={40 + width * (i + 0.5)} width={width} grouped={spec.mark === "grouped"} y={y} />
              )}
            </g>
          );
        })}
      </svg>
      <ComparisonKey entries={entries} active={inspect.active} spec={spec} hidden={legend} />
    </figure>
  );
}

function ComparisonKey({
  entries,
  active,
  spec,
  hidden,
}: {
  entries: Entry[];
  active: ReadonlySignal<string | null>;
  spec: ComparisonSpec;
  hidden: Signal<readonly string[]> | null;
}) {
  const reading = useMemo(() => {
    const row = computed(() => (entries.find((entry) => entry.row.id === active.value) ?? entries[0]!).row);
    return {
      label: computed(() => (entries[0]!.marks.length ? row.value.label : "No visible series")),
      values: spec.series.map(({ id }) => computed(() => (hidden?.value.includes(id) ? "" : row.value.values[id]!))),
    };
  }, [entries, active, spec, hidden]);
  return (
    <figcaption data-chart-reading="" class="mt-2 flex flex-wrap items-center justify-center gap-x-3 gap-y-1">
      <span class="font-medium">{reading.label} </span>
      {spec.series.map(({ id, label, color: fill }, i) => (
        <SeriesKey key={id} id={id} label={label} color={spec.mark === "slope" ? undefined : (fill ?? color(i))} hidden={hidden}>
          {reading.values[i]}
        </SeriesKey>
      ))}
    </figcaption>
  );
}

function Columns({ entry: { row, marks }, position, width, grouped, y }: { entry: Entry; position: number; width: number; grouped: boolean; y: (v: number) => number }) {
  const band = Math.min(64, width * 0.72),
    unit = band / (grouped && marks.length ? marks.length : 1);
  return (
    <>
      {marks.map(({ field, start, end, fill }, j) => (
        <rect
          key={field.id}
          x={position - band / 2 + (grouped ? (j + 0.05) * unit : 0)}
          y={y(Math.max(start, end))}
          height={Math.abs(y(end) - y(start))}
          width={unit * (grouped ? 0.9 : 1)}
          fill={fill}
          rx={radius}
          class={motion}
        />
      ))}
      <text x={position} y="170" text-anchor="middle">
        {row.label}
      </text>
    </>
  );
}
