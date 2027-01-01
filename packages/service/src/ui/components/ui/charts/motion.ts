import { useLayoutEffect, useRef } from "preact/hooks";

// The renderer owns the final geometry. Move it from the previous time origin without interpolating path commands.
export function usePlotMotion(start: number, end: number, ratio = 1, interval?: number) {
  const group = useRef<SVGGElement>(null);
  const remaining = useRef(0);
  const previous = useRef({ start, end, ratio });
  useLayoutEffect(() => {
    const el = group.current;
    const prev = previous.current;
    previous.current = { start, end, ratio };
    const unfinished = remaining.current;
    remaining.current = 0;
    const span = end - start;
    const advance = start - prev.start;
    if (
      !el ||
      !ratio ||
      ratio !== prev.ratio ||
      !span ||
      advance <= 0 ||
      advance >= span ||
      span !== prev.end - prev.start ||
      matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return;
    const duration = getComputedStyle(el).getPropertyValue("--plot-duration").trim() || "180ms";
    const ms = parseFloat(duration) * (duration.endsWith("ms") ? 1 : 1000);
    if (!(ms > 0)) return;
    const offset = unfinished + ((100 * advance) / span) * ratio;
    // A regular feed spends the whole sample interval moving. Manual steps use the theme duration.
    const continuous = interval !== undefined && Number.isFinite(interval) && interval > 0;
    const animation = el.animate([{ transform: `translateX(${offset}%)` }, { transform: "translateX(0)" }], {
      duration: continuous ? interval : ms,
      easing: continuous ? "linear" : "cubic-bezier(.2,.65,.3,1)",
    });
    return () => {
      // A second tick may arrive mid-frame. Start it at the current visual offset.
      const progress = animation.effect?.getComputedTiming().progress;
      remaining.current = offset * (1 - (progress ?? 1));
      animation.cancel();
    };
  }, [start, end, ratio, interval]);
  return group;
}
