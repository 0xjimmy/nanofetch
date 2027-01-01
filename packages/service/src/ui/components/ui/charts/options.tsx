import { createContext, type ComponentChildren } from "preact";
import { useContext, useMemo, useRef } from "preact/hooks";
import { useSignal } from "@preact/signals";
import { read, type Reactive, type ReactiveProps } from "../../../lib/reactive";

export type ChartGuide = "auto" | "always" | "off";
export type ChartHighlight = "cell" | "row" | "column" | "cross";
export type ChartTooltip = boolean | "fixed";
export type ChartReading = { label: string; fields: readonly string[] };
const defaults = { hover: true, zoom: true, axisScale: false, selection: true, outline: true, highlight: "cell" as ChartHighlight };
const Options = createContext(defaults);

export function useChartOptions() {
  return useContext(Options);
}

export type ChartSurfaceProps = Partial<ReactiveProps<typeof defaults>> & {
  children: ComponentChildren;
  /** Local CSS tokens, e.g. --chart-1 or --plot-stroke. */
  style?: Reactive<string>;
  motion?: Reactive<boolean>;
  guide?: Reactive<ChartGuide>;
  tooltip?: Reactive<ChartTooltip>;
  /** Return plain text. Separate rows with line breaks or return an empty string to hide the tooltip. */
  formatTooltip?: (reading: ChartReading) => string;
};

function reading(root: HTMLElement, target: Element): ChartReading {
  // A mark's accessible description wins over the chart-wide reading.
  for (let hit: Element | null = target; hit && hit !== root; hit = hit.parentElement) {
    const text = hit.querySelector(":scope > desc, :scope > title")?.textContent?.trim();
    if (text) {
      const [label = "", ...fields] = text.split(/\s+·\s+/);
      return { label, fields };
    }
  }
  const output = root.querySelector<HTMLElement>("[data-chart-reading],figcaption output");
  if (!output) return { label: "", fields: [] };
  const lines = Array.from(output.children, (child) => (child.getAttribute("aria-pressed") === "false" ? "" : (child.textContent?.trim() ?? ""))).filter(Boolean);
  if (lines.length > 1 || output.querySelector('[aria-pressed="false"]')) return { label: lines[0]!, fields: lines.slice(1) };
  return { label: output.textContent?.trim() ?? "", fields: [] };
}

function defaultText({ label, fields }: ChartReading) {
  return [label, ...fields].join(fields.length > 1 ? "\n" : " ");
}

// Keep inspection independent of the tooltip and the selected cell outline.
const guides = {
  always: "",
  off: "[&_[data-chart-guide]]:invisible",
  auto: [
    "[&_[data-chart-guide]]:invisible",
    "data-chart-hover:has-[svg:hover,[data-pane]:hover,[data-slot=inspectable-sparkline]:hover]:[&_[data-chart-guide]]:visible",
    "not-has-[[data-pointer-focus]]:has-[[role=slider]:focus-visible,input[type=range]:focus-visible]:[&_[data-chart-guide]]:visible",
    "has-[svg:active,[role=slider]:active,input[type=range]:active]:[&_[data-chart-guide]]:visible",
  ].join(" "),
} satisfies Record<ChartGuide, string>;

// One boundary shares gesture settings between nested panes. The overlay leaves chart layout and focus intact.
export function ChartSurface({ children, style: tokens = "", motion = true, guide = "auto", tooltip = true, formatTooltip = defaultText, ...props }: ChartSurfaceProps) {
  const mode = read(guide),
    show = read(tooltip);
  const hover = read(props.hover ?? defaults.hover),
    zoom = read(props.zoom ?? defaults.zoom);
  const axisScale = read(props.axisScale ?? defaults.axisScale);
  const selection = read(props.selection ?? defaults.selection),
    outline = read(props.outline ?? defaults.outline);
  const highlight = read(props.highlight ?? defaults.highlight);
  const options = useMemo(() => ({ hover, zoom, axisScale, selection, outline, highlight }), [hover, zoom, axisScale, selection, outline, highlight]);
  const text = useSignal("");
  const style = useSignal("");
  const pending = useRef(0);
  function hide() {
    cancelAnimationFrame(pending.current);
    text.value = "";
  }
  function position(event: PointerEvent) {
    const target = event.target as Element;
    const root = event.currentTarget as HTMLElement;
    if (
      target.closest("button, [data-chart-axis]") ||
      !show ||
      (!hover && !event.buttons && event.pointerType !== "touch") ||
      !target.closest("svg,[data-pane],[data-slot=inspectable-sparkline]")
    )
      return hide();
    const { clientX, clientY } = event;
    cancelAnimationFrame(pending.current);
    // Read the updated legend once per frame, after reactive bindings have settled.
    pending.current = requestAnimationFrame(() => {
      if (!root.contains(target)) return;
      text.value = formatTooltip(reading(root, target));
      if (show === "fixed") {
        style.value = "inset-inline-end:0;top:0";
        return;
      }
      const box = root.getBoundingClientRect();
      const left = Math.max(0, Math.min(box.width - 208, clientX - box.left - 96));
      const y = clientY - box.top;
      style.value = `left:${left}px;top:${y}px;transform:translateY(${y > box.height / 2 ? "calc(-100% - 14px)" : "14px"})`;
    });
  }
  return (
    <Options.Provider value={options}>
      <div
        data-slot="chart-surface"
        style={read(motion) ? read(tokens) || undefined : read(tokens) + ";--plot-duration:0ms"}
        data-chart-hover={hover || undefined}
        data-guide={mode}
        class={
          "relative min-w-0 motion-reduce:[--plot-duration:0ms]! motion-safe:starting:opacity-0 motion-safe:transition-opacity motion-safe:duration-[var(--plot-duration,180ms)] " +
          guides[mode]
        }
        onPointerMove={position}
        onPointerDown={position}
        onPointerLeave={(e) => {
          if (e.pointerType !== "touch") hide();
        }}
        onPointerUp={(e) => {
          if (e.pointerType === "touch") position(e);
        }}
        onPointerCancel={hide}
        onKeyDown={(event) => {
          if (event.key === "Escape") hide();
        }}
      >
        {children}
        {show && (
          <div
            aria-hidden="true"
            data-slot="chart-tooltip"
            class="pointer-events-none absolute z-10 w-max max-w-[min(100%,208px)] whitespace-pre-line tabular-nums wrap-anywhere rounded-lg border bg-popover/95 px-3 py-2 text-xs leading-5 font-medium text-popover-foreground shadow-md empty:hidden"
            style={style}
          >
            {text}
          </div>
        )}
      </div>
    </Options.Provider>
  );
}
