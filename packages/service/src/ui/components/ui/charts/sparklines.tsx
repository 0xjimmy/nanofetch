import { plotFocus } from "./focus";
import { useChartOptions } from "./options";
import { useMemo } from "preact/hooks";
import { computed, useSignal } from "@preact/signals";
import { read, write, type Reactive } from "../../../lib/reactive";
import { Sparkline, type SparklineProps } from "../sparkline";

export { Sparkline };
export type InspectableSparklineProps = Pick<SparklineProps, "values" | "aria-label" | "curve"> & {
  variant?: Exclude<SparklineProps["variant"], "range" | undefined>;
  index?: Reactive<number>;
  onIndexChange?: (index: number) => void;
  format?: (value: number | null, index: number) => string;
};

function formatSample(value: number | null, index: number) {
  return "Sample " + (index + 1) + " · " + (value ?? "Missing");
}

export function InspectableSparkline({ values, variant = "line", curve = "linear", index, onIndexChange, format = formatSample, "aria-label": label }: InspectableSparklineProps) {
  const { hover } = useChartOptions();
  const local = useSignal(0);
  const selected = index ?? local;
  const length = read(values).length;
  const { active, position, reading } = useMemo(() => {
    const active = computed(() => Math.max(0, Math.min(length - 1, Math.round(read(selected)) || 0)));
    const position = computed(() => {
      const i = active.value;
      const x = variant === "line" || variant === "area" ? (length <= 1 ? 50 : 2 + (96 * i) / (length - 1)) : (100 * (i + 0.5)) / Math.max(1, length);
      return "inset-inline-start:" + x + "%";
    });
    const reading = computed(() => {
      if (!length) return "No samples";
      const i = active.value;
      const value = read(values)[i];
      return format(value != null && Number.isFinite(value) ? value : null, i);
    });
    return { active, position, reading };
  }, [selected, values, variant, format, length]);
  function change(i: number) {
    if (!length || active.peek() === i) return;
    write(selected, i);
    onIndexChange?.(i);
  }
  return (
    <div class="grid w-full gap-2" data-slot="inspectable-sparkline">
      <output data-chart-reading class="text-sm text-foreground tabular-nums">
        {reading}
      </output>
      <div {...plotFocus} class="relative select-none rounded-sm not-data-pointer-focus:has-[:focus-visible]:ring-2 ring-ring">
        <Sparkline values={values} variant={variant} curve={curve} aria-label={label} class="block h-9 w-full" />
        {length > 0 && <span aria-hidden="true" class="pointer-events-none absolute inset-y-0 w-px bg-foreground" data-chart-guide="" style={position} />}
        <input
          type="range"
          class="absolute inset-0 h-full w-full cursor-crosshair opacity-0 outline-none"
          aria-label={label}
          aria-valuetext={reading}
          min={0}
          max={Math.max(0, length - 1)}
          value={active}
          disabled={length < 2}
          onInput={(e) => change(e.currentTarget.valueAsNumber)}
          onPointerMove={(e) => {
            if (!hover || e.pointerType !== "mouse" || e.buttons) return;
            const el = e.currentTarget;
            const box = el.getBoundingClientRect();
            const fraction = (e.clientX - box.left) / box.width;
            const x = getComputedStyle(el).direction === "rtl" ? 1 - fraction : fraction;
            const i = variant === "line" || variant === "area" ? Math.round(((x - 0.02) / 0.96) * (length - 1)) : Math.floor(x * length);
            change(Math.max(0, Math.min(length - 1, i)));
          }}
        />
      </div>
    </div>
  );
}
