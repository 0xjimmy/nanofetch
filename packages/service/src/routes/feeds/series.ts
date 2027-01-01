import { NanoFetchError, type Hash, type createNanoFetchClient } from "@nanofetch/sdk";
import type { PlotCandle } from "@/components/ui/charts/markets";
import type { Sample } from "./data";

// The area sparkline fills to zero. Offset only the plotted heights so small
// price moves remain visible. The inspector reads the original samples.
export function areaHeights(samples: readonly Sample[]) {
  const values = samples.flatMap(({ value }) => value === null ? [] : [value]);
  if (!values.length) return samples.map(() => null);
  const low = Math.min(...values);
  const span = Math.max(...values) - low;
  return samples.map(({ value }) => value === null ? null : span ? (value - low) / span + 0.15 : 1);
}

// Input is chronological. Align to UTC boundaries and skip empty intervals.
export function priceCandles(samples: readonly Sample[], widthMs: number): PlotCandle[] {
  const candles: PlotCandle[] = [];
  for (const { time, value } of samples) {
    if (value === null) continue;
    const start = Math.floor(time / widthMs) * widthMs;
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

// Merge finer OHLC buckets into coarser UTC-aligned buckets without losing intra-bucket highs/lows.
export function rebinCandles(candles: readonly PlotCandle[], widthMs: number): PlotCandle[] {
  const merged: PlotCandle[] = [];
  for (const [time, open, high, low, close] of candles) {
    const start = Math.floor(time / widthMs) * widthMs;
    const last = merged.at(-1);
    if (last && last[0] === start) {
      merged[merged.length - 1] = [start, last[1], Math.max(last[2], high), Math.min(last[3], low), close];
    } else {
      merged.push([start, open, high, low, close]);
    }
  }
  return merged;
}

// Chain each candle's open to the previous candle's close so periodic oracle ticks
// render directional bodies while preserving intra-bucket highs and lows as wicks.
export function chainCandles(candles: readonly PlotCandle[]): PlotCandle[] {
  const out: PlotCandle[] = [];
  for (const [time, open, high, low, close] of candles) {
    const prev = out.at(-1);
    const chainedOpen = prev ? prev[4] : open;
    out.push([time, chainedOpen, Math.max(chainedOpen, high), Math.min(chainedOpen, low), close]);
  }
  return out;
}

const CANDLE_WIDTHS_MS = [
  60_000,
  300_000,
  600_000,
  900_000,
  1_800_000,
  3_600_000,
  7_200_000,
  14_400_000,
  21_600_000,
  43_200_000,
  86_400_000,
];

function bucketCount(times: readonly number[], widthMs: number) {
  let count = 0;
  let last = Number.NaN;
  for (const time of times) {
    const start = Math.floor(time / widthMs);
    if (start !== last) {
      count++;
      last = start;
    }
  }
  return count;
}

// Pick the coarsest standard candle interval up to rangeBucketMs that yields enough
// candles for the available data, stepping down to finer timescales on 7D/30D when
// only a small amount of history exists. If no buckets merge, snap up to feed cadence.
export function adaptiveCandleWidthMs(
  times: readonly number[],
  rangeBucketMs: number,
  feedIntervalSeconds: number,
  minBucketMs: number,
  minCandles = 12,
) {
  const feedIntervalMs = feedIntervalSeconds * 1000;
  if (!times.length) return Math.max(rangeBucketMs, feedIntervalMs);
  const floor = Math.max(60_000, minBucketMs);
  const goal = Math.min(minCandles, bucketCount(times, floor));
  let chosen = floor;
  for (const width of CANDLE_WIDTHS_MS) {
    if (width < floor || width > rangeBucketMs) continue;
    if (bucketCount(times, width) >= goal) chosen = width;
  }
  const chosenCount = bucketCount(times, chosen);
  for (const width of CANDLE_WIDTHS_MS) {
    if (width <= chosen || width > feedIntervalMs) continue;
    if (bucketCount(times, width) === chosenCount) chosen = width;
  }
  return chosen;
}

export function formatInterval(ms: number) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

export function hasGaps(times: readonly number[], intervalMs: number) {
  for (let i = 1; i < times.length; i++) {
    if (times[i]! - times[i - 1]! >= 2 * intervalMs) return true;
  }
  return false;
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

export function bucketCloses(candles: readonly PlotCandle[]): Sample[] {
  return candles.map(([time, , , , value]) => ({ time, value }));
}
