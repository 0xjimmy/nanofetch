import { batch, useSignal, type Signal } from "@preact/signals";
import { useLayoutEffect, useMemo, useRef } from "preact/hooks";
import { plotFocus, plotOutline } from "./focus";
import type { TargetedPointerEvent, TargetedWheelEvent } from "preact";
import { useChartOptions } from "./options";

type Window = readonly [number, number];
type Extent = { first: number; last: number; window: Window };
const clamp = (x: number, min: number, max: number) => Math.min(max, Math.max(min, x));

// Use domain coordinates so irregular samples and gaps keep their relative width.
export function chartWindow(xs: readonly number[], span: number, start: number): Window | null {
  const first = xs[0]!,
    last = xs.at(-1)!;
  if (xs.length < 3 || !(span > 0) || span >= last - first) return null;
  const left = clamp(start, first, last - span);
  let a = 0,
    b = xs.length;
  while (a < b) {
    const m = (a + b) >>> 1;
    if (xs[m]! < left) a = m + 1;
    else b = m;
  }
  if (a + 1 < xs.length && xs[a + 1]! <= left + span) return [left, left + span];
  // Keep at least two observations when zooming into a large gap.
  const i = clamp(a - 1, 0, xs.length - 2);
  return [Math.min(left, xs[i]!), Math.max(left + span, xs[i + 1]!)];
}

export type ChartViewport = {
  /** Optional shared time window. Reset writes the full sample extent. */
  x?: Signal<Window>;
  /** Align gesture output to sample times for a linked ChartBrush. */
  snap?: boolean;
  /** Limit the handles enabled by ChartSurface axisScale. */
  axes?: boolean | "x" | "y";
};

export function scaledDomain([low, high]: Window, scale: number): Window {
  const inset = ((high - low) * (1 - 1 / scale)) / 2;
  return [low + inset, high - inset];
}

// Coordinates are ordered. A brush picks the earlier sample on a tie and the cursor picks the later one.
export function nearestIndex<T>(rows: readonly T[], value: number, time: (row: T) => number, earlier = false) {
  let lo = 0,
    hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (time(rows[mid]!) < value) lo = mid + 1;
    else hi = mid;
  }
  if (!lo) return 0;
  const left = value - time(rows[lo - 1]!),
    right = time(rows[lo]!) - value;
  return left < right || (earlier && left === right) ? lo - 1 : lo;
}
export function nearest(xs: readonly number[], value: number, earlier = false) {
  return nearestIndex(xs, value, (x) => x, earlier);
}
export function snapWindow(xs: readonly number[], [a, b]: Window): Window {
  const left = Math.min(xs.length - 2, nearest(xs, a, true));
  return [xs[left]!, xs[Math.max(left + 1, nearest(xs, b, true))]!];
}

type Config<T extends Element> = {
  follow?: boolean;
  viewport: ChartViewport | undefined;
  start: number;
  end: number;
  onInspect: (fraction: number, event: TargetedPointerEvent<T>) => void;
};
export function useChartViewport<T extends Element>(xs: readonly number[], { follow, viewport, start, end, onInspect }: Config<T>) {
  const { hover, zoom, axisScale } = useChartOptions();
  const shared = viewport?.x;
  const state = useSignal<Extent | null>(null);
  const vertical = useSignal(new Map<string, number>());
  const pointers = useRef(new Map<number, number>());
  const first = xs[0] ?? 0,
    last = xs.at(-1) ?? 0;
  const enabled = zoom && xs.length > 2 && last > first;
  const axes = axisScale && zoom && xs.length > 1 && viewport?.axes !== false;
  const xAxis = enabled && axes && viewport?.axes !== "y";
  const maxZoom = useMemo(() => {
    if (!xAxis) return 100;
    let gap = Infinity;
    for (let i = 1; i < xs.length; i++) if (xs[i]! > xs[i - 1]!) gap = Math.min(gap, xs[i]! - xs[i - 1]!);
    return Math.ceil((100 * (last - first)) / gap);
  }, [xAxis, xs, first, last]);
  const yAxis = axes && viewport?.axes !== "x";
  function local(current: Extent | null) {
    if (!current || !enabled) return null;
    if (current.first === first && current.last === last) return current.window;
    // Translate a rolling window by the elapsed time. An external range always stays in absolute coordinates.
    if (!follow || last - first !== current.last - current.first) return null;
    const [a, b] = current.window;
    return chartWindow(xs, b - a, a + last - current.last);
  }
  const external = shared?.value;
  const range = external ? (external[0] > first || external[1] < last ? external : null) : local(state.value);
  // Keep sub-sample movement until it crosses the next brush handle.
  const pending = useRef<{ written: Window; raw: Window } | null>(null);
  function limits(): Window {
    const value = shared?.peek();
    if (value) return pending.current?.written === value ? pending.current.raw : value;
    return local(state.peek()) ?? [first, last];
  }
  const frame = useRef(0);
  const target = useRef<Window | null>(null);
  function stop() {
    if (frame.current) cancelAnimationFrame(frame.current);
    frame.current = 0;
    target.current = null;
  }
  // Cancel the browser frame when ownership or the data extent changes.
  useLayoutEffect(() => stop, [first, last, enabled, shared]);
  function write(window: Window | null) {
    if (shared) {
      const raw: Window = window ?? [first, last];
      const next = viewport?.snap && window ? snapWindow(xs, raw) : raw;
      const prev = shared.peek();
      if (prev[0] !== next[0] || prev[1] !== next[1]) shared.value = next;
      pending.current = { written: shared.peek(), raw };
    } else state.value = window ? { first, last, window } : null;
  }
  function reset() {
    stop();
    batch(() => {
      if (enabled || shared) write(null);
      vertical.value = new Map();
    });
  }
  function change(span: number, left: number) {
    stop();
    write(chartWindow(xs, span, left));
  }
  function scale(factor: number, anchor: number, el?: Element) {
    const [a, b] = target.current ?? limits();
    const span = (b - a) * factor;
    const next = chartWindow(xs, span, a + anchor * (b - a - span));
    stop();
    // Direct manipulation and shared windows must track the input exactly.
    if (!el || shared || (!next && !range) || matchMedia("(prefers-reduced-motion: reduce)").matches) return write(next);
    const duration = getComputedStyle(el).getPropertyValue("--plot-duration").trim() || "180ms";
    const ms = Math.min(120, parseFloat(duration) * (duration.endsWith("ms") ? 1 : 1000));
    if (!(ms > 0)) return write(next);
    const from = limits(),
      at = performance.now();
    const to: Window = next ?? [first, last];
    target.current = to;
    const draw = (now: number) => {
      const t = 1 - Math.pow(1 - clamp((now - at + 16) / ms, 0, 1), 3);
      if (t === 1) {
        stop();
        write(next);
        return;
      }
      const left = from[0] + (to[0] - from[0]) * t;
      const right = from[1] + (to[1] - from[1]) * t;
      write(chartWindow(xs, right - left, left));
      frame.current = requestAnimationFrame(draw);
    };
    draw(at);
  }
  const drag = useRef<{ id: number; position: number } | null>(null);
  const yScale = (id: string) => (yAxis ? (vertical.value.get(id) ?? 1) : 1);
  function axis(label: string, id?: string) {
    const y = id !== undefined;
    const level = y ? yScale(id) : range && range[1] > range[0] ? (last - first) / (range[1] - range[0]) : 1;
    function adjust(factor: number) {
      if (!y) return scale(1 / factor, 0.5);
      const scales = new Map(vertical.peek());
      const next = clamp((scales.get(id) ?? 1) * factor, 0.25, 16);
      if (Math.abs(next - 1) < 1e-6) scales.delete(id);
      else scales.set(id, next);
      vertical.value = scales;
    }
    return {
      ...plotFocus,
      "data-chart-axis": y ? "y" : "x",
      role: "slider" as const,
      tabIndex: 0,
      "aria-label": label,
      "aria-orientation": y ? ("vertical" as const) : ("horizontal" as const),
      "aria-valuemin": y ? 25 : 100,
      "aria-valuenow": Math.round(level * 100),
      "aria-valuemax": y ? 1600 : maxZoom,
      "aria-valuetext": Math.round(level * 100) + "%",
      title: "Drag or use arrow keys to scale. Double-click or press 0 to reset.",
      class: plotOutline + (y ? " cursor-ns-resize touch-none" : " cursor-ew-resize touch-pan-y"),
      onPointerDown(e: TargetedPointerEvent<HTMLDivElement>) {
        if (e.button !== 0) return;
        stop();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, position: y ? -e.clientY : e.clientX };
      },
      onPointerMove(e: TargetedPointerEvent<HTMLDivElement>) {
        const prev = drag.current;
        if (prev?.id !== e.pointerId || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const position = y ? -e.clientY : e.clientX;
        adjust(Math.exp((position - prev.position) * 0.009));
        prev.position = position;
      },
      onLostPointerCapture() {
        drag.current = null;
      },
      onDblClick: reset,
      onKeyDown(e: KeyboardEvent) {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (["ArrowRight", "ArrowUp", "+", "="].includes(e.key)) adjust(1.15);
        else if (["ArrowLeft", "ArrowDown", "-"].includes(e.key)) adjust(1 / 1.15);
        else if (e.key === "0" || e.key === "Home") reset();
        else return;
        e.preventDefault();
      },
    };
  }
  function fraction(el: T, clientX: number) {
    const box = el.getBoundingClientRect();
    return clamp(((clientX - box.left) / box.width - start) / (end - start), 0, 1);
  }
  function release(e: TargetedPointerEvent<T>) {
    pointers.current.delete(e.pointerId);
  }
  const bind = {
    style: { touchAction: "pan-y" },
    onPointerDown(e: TargetedPointerEvent<T>) {
      if (e.button !== 0) return;
      stop();
      const position = fraction(e.currentTarget, e.clientX);
      if (enabled) {
        pointers.current.set(e.pointerId, position);
        e.currentTarget.setPointerCapture(e.pointerId);
      }
      if (pointers.current.size < 2) onInspect(position, e);
    },
    onPointerMove(e: TargetedPointerEvent<T>) {
      const contacts = pointers.current;
      const pos = fraction(e.currentTarget, e.clientX);
      const prev = contacts.get(e.pointerId);
      if (enabled && prev !== undefined) {
        contacts.set(e.pointerId, pos);
        const [a, b] = limits();
        if (contacts.size === 2) {
          const other = Array.from(contacts).find(([id]) => id !== e.pointerId)![1];
          if (Math.abs(other - prev) > 0.02 && Math.abs(other - pos) > 0.02) scale(Math.abs((other - prev) / (other - pos)), other);
          return;
        }
        if (range) {
          change(b - a, a + (prev - pos) * (b - a));
          return;
        }
      }
      if (hover || e.buttons) onInspect(pos, e);
    },
    onPointerCancel: release,
    onPointerUp: release,
    onLostPointerCapture: release,
    onWheel(e: TargetedWheelEvent<T>) {
      if (!enabled || !e.cancelable || !e.deltaY) return;
      const plot = e.currentTarget;
      if (!e.ctrlKey && !e.metaKey && !plot.matches(":focus") && !plot.previousElementSibling?.matches("input[type=range]:focus")) return;
      e.preventDefault();
      const delta = e.deltaY * (e.deltaMode === 1 ? 16 : 1);
      scale(Math.exp(clamp(delta, -160, 160) * 0.0015), fraction(e.currentTarget, e.clientX), e.currentTarget);
    },
    onDblClick: reset,
    onKeyDown(e: KeyboardEvent) {
      if ((!enabled && !yAxis) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (!enabled && e.key !== "0") return;
      if (e.key === "+" || e.key === "=") scale(1 / 1.15, 0.5, e.currentTarget as Element);
      else if (e.key === "-") scale(1.15, 0.5, e.currentTarget as Element);
      else if (e.key === "0") reset();
      else if (range && (e.key === "PageUp" || e.key === "PageDown")) {
        const span = range[1] - range[0];
        change(span, range[0] + span * (e.key === "PageUp" ? -0.5 : 0.5));
      } else return;
      e.preventDefault();
    },
  };
  return { range, bind, reset, axis, xAxis, yAxis, yScale, zoomed: (enabled && !!range) || (yAxis && vertical.value.size > 0) };
}
