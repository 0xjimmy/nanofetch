import { test } from "bun:test";
import assert from "node:assert/strict";
import { monotonePath } from "../src/ui/lib/line-segments.ts";
import {
  adaptiveCandleWidthMs, bucketCloses, chainCandles, formatInterval, hasGaps, priceCandles, rebinCandles,
} from "../src/routes/feeds/series.ts";

test("monotonePath interpolates smoothly without overshooting extrema", () => {
  assert.equal(monotonePath([]), "");
  assert.equal(monotonePath([{ x: 10, y: 20 }]), "M10 20");
  assert.equal(monotonePath([{ x: 0, y: 10 }, { x: 10, y: 20 }]), "M0 10L10 20");
  const path = monotonePath([
    { x: 0, y: 100 },
    { x: 10, y: 100 },
    { x: 20, y: 20 },
    { x: 30, y: 20 },
  ]);
  assert.match(path, /^M0 100C/);
  // All Bezier y control points must remain within [20, 100] (no overshoot).
  const cubics = [...path.matchAll(/C([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+)/g)];
  assert.equal(cubics.length, 3);
  for (const [, , y1, , y2, , y] of cubics) {
    for (const v of [Number(y1), Number(y2), Number(y)]) {
      assert.ok(v >= 20 && v <= 100, `overshoot y=${v}`);
    }
  }
});

test("rebinCandles and chainCandles build directional bodies while preserving intra-bucket wicks", () => {
  const hour = 3_600_000;
  const raw = [
    [hour * 1, 100, 100, 100, 100] as const,
    [hour * 1 + 600_000, 103, 105, 99, 102] as const,
    [hour * 2, 106, 106, 106, 106] as const,
    [hour * 3, 101, 101, 101, 101] as const,
  ];
  const merged = rebinCandles(raw, hour);
  assert.deepEqual(merged, [
    [hour * 1, 100, 105, 99, 102],
    [hour * 2, 106, 106, 106, 106],
    [hour * 3, 101, 101, 101, 101],
  ]);
  const chained = chainCandles(merged);
  assert.deepEqual(chained, [
    [hour * 1, 100, 105, 99, 102],
    [hour * 2, 102, 106, 102, 106],
    [hour * 3, 106, 106, 101, 101],
  ]);
  assert.deepEqual(bucketCloses(chained), [
    { time: hour * 1, value: 102 },
    { time: hour * 2, value: 106 },
    { time: hour * 3, value: 101 },
  ]);
});

test("adaptiveCandleWidthMs scales down on 7D/30D for small datasets and steps up as candles accumulate", () => {
  const min = 60_000;
  const hour = 3_600_000;
  // 11 hourly observations on 30D (4h target): uses 1h candles until enough data exists for 2h/4h.
  const elevenHours = Array.from({ length: 11 }, (_, i) => (i + 1) * hour);
  assert.equal(adaptiveCandleWidthMs(elevenHours, 4 * hour, 3600, min), hour);
  // Same 11 hourly observations on 24H (10m target): snaps up without merging to 1h candles.
  assert.equal(adaptiveCandleWidthMs(elevenHours, 10 * min, 3600, min), hour);
  // 30 hourly observations on 30D: 4h yields only 8 (< 12), so steps to 2h (15 candles).
  const thirtyHours = Array.from({ length: 30 }, (_, i) => (i + 1) * hour);
  assert.equal(adaptiveCandleWidthMs(thirtyHours, 4 * hour, 3600, min), 2 * hour);
  // 48 hourly observations on 30D: 4h yields 12+ candles, so uses 4h.
  const fortyEightHours = Array.from({ length: 48 }, (_, i) => (i + 1) * hour);
  assert.equal(adaptiveCandleWidthMs(fortyEightHours, 4 * hour, 3600, min), 4 * hour);
  // 20 observations spaced 6m apart over 2h on 7D (1h target): steps down to 10m (12 candles).
  const burst = Array.from({ length: 20 }, (_, i) => i * 6 * min);
  assert.equal(adaptiveCandleWidthMs(burst, hour, 3600, min), 10 * min);
  // When only pre-bucketed series is available (minBucketMs = 4h), respects floor.
  assert.equal(adaptiveCandleWidthMs(elevenHours, 4 * hour, 3600, 4 * hour), 4 * hour);
});

test("formatInterval, priceCandles, and hasGaps handle hourly and daily feeds", () => {
  assert.equal(formatInterval(60_000), "1m");
  assert.equal(formatInterval(3_600_000), "1h");
  assert.equal(formatInterval(14_400_000), "4h");
  assert.equal(formatInterval(86_400_000), "1d");
  assert.equal(hasGaps([0, 3_600_000, 7_200_000], 3_600_000), false);
  assert.equal(hasGaps([0, 10_800_000], 3_600_000), true);
  assert.deepEqual(priceCandles([
    { time: 1_000, value: 10 },
    { time: 2_000, value: 15 },
    { time: 3_000, value: 12 },
  ], 60_000), [[0, 10, 15, 10, 12]]);
});
