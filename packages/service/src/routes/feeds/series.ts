import type { PlotCandle } from "@/components/ui/charts/markets";
import type { Sample } from "./data";

// The area sparkline fills to zero. Offset only the plotted heights so small
// price moves remain visible. The inspector reads the original samples.
export function areaHeights(samples: readonly Sample[]) {
  const values = samples.flatMap(({ value }) => value === null ? [] : [value]);
  const low = Math.min(...values);
  const span = Math.max(...values) - low;
  return samples.map(({ value }) => value === null ? null : span ? (value - low) / span + 0.15 : 1);
}

// Input is chronological. Align to UTC boundaries and skip empty intervals.
export function priceCandles(samples: readonly Sample[], minutes: number): PlotCandle[] {
  const width = minutes * 60_000;
  const candles: PlotCandle[] = [];
  for (const { time, value } of samples) {
    if (value === null) continue;
    const start = Math.floor(time / width) * width;
    const last = candles.at(-1);
    if (last && last[0] === start) {
      const [, open, high, low] = last;
      candles[candles.length - 1] = [start, open, Math.max(high, value), Math.min(low, value), value];
    } else {
      candles.push([start, value, value, value, value]);
    }
  }
  return candles;
}
