import { NanoFetchError, type Hash, type createNanoFetchClient } from "@nanofetch/sdk";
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

export async function loadSeries(api: ReturnType<typeof createNanoFetchClient>, hash: Hash, from: number, to: number, bucket: number) {
  try {
    const { items } = await api.getFeedSeries(hash, { from, to, bucket });
    return items.map(({ time, open, high, low, close }): PlotCandle => [time, open, high, low, close]);
  } catch (error) {
    // Older gateways only serve paged history.
    if (error instanceof NanoFetchError && (error.status === 404 || error.status === 501)) return null;
    throw error;
  }
}

export function bucketCloses(candles: PlotCandle[], interval: number) {
  const samples: Sample[] = [];
  for (const [time, , , , value] of candles) {
    const previous = samples.at(-1);
    if (previous && time - previous.time >= 2 * interval) {
      samples.push({ time: previous.time + interval, value: null });
    }
    samples.push({ time, value });
  }
  return samples;
}
