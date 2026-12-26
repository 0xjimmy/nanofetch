import { expect, test } from "bun:test";
import { bucketCloses, loadSeries } from "./series";

const first = { time: 120_000, open: 0, high: 1, low: 0, close: 0 };
const last = { ...first, time: 240_000, close: 1 };

function read(items: unknown[]) {
  return loadSeries(async () => Response.json({ items }), "hash", 100_000, 300_000, 60_000);
}

test("public charts keep zero and break the line at missing buckets", async () => {
  const series = await read([first, last]);
  expect(series).toEqual([[120_000, 0, 1, 0, 0], [240_000, 0, 1, 0, 1]]);
  if (!series) throw new Error("Expected a series.");
  expect(bucketCloses(series, 60_000)).toEqual([
    { time: 120_000, value: 0 }, { time: 180_000, value: null }, { time: 240_000, value: 1 },
  ]);
  expect(await read([])).toEqual([]);
});

test("public charts reject invalid or unordered buckets", async () => {
  for (const items of [[first, first], [last, first], [{ ...first, low: 1 }], [{ ...first, time: 300_000 }], [{ ...first, high: null }]]) {
    await expect(read(items)).rejects.toThrow("Invalid feed bucket");
  }
});
