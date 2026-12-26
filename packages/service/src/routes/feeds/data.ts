import { reading } from "../../feed-meta";
import type { browserClient } from "@/layout";
import { NanoFetchError, type Hash, type PublicFeedValue, type TrackedFeed } from "@nanofetch/sdk";
import { loadSeries } from "./series";

export function feedNumber(row: PublicFeedValue, feed?: TrackedFeed) {
  return reading(row.payload, feed).value;
}

export type Sample = { time: number; value: number | null };

// History arrives newest first. Keep the first value for each timestamp and
// insert one break per gap, regardless of how long collection stopped.
export function feedSamples(rows: readonly PublicFeedValue[], intervalSeconds: number, feed?: TrackedFeed) {
  const samples: Sample[] = [];
  const interval = intervalSeconds * 1000;
  for (const row of rows) {
    const time = row.observedAtMs;
    const newer = samples.at(-1);
    if (newer?.time === time) continue;
    if (newer && newer.time - time >= 2 * interval) {
      samples.push({ time: time + interval, value: null });
    }
    samples.push({ time, value: feedNumber(row, feed) });
  }
  return samples.reverse();
}

async function latestValue(api: ReturnType<typeof browserClient>, hash: Hash) {
  try {
    return await api.getFeedLatest(hash);
  } catch (error) {
    if (error instanceof NanoFetchError && error.code === "NO_VALUE") return null;
    throw error;
  }
}

export function isStale(feed: TrackedFeed, row: PublicFeedValue, now: number) {
  return now - row.observedAtMs >= 2 * feed.intervalSeconds * 1000;
}

type Summary = { feed: TrackedFeed; latest: PublicFeedValue | null; stale: boolean };
export type Preview = Summary & { trend: Sample[] };

export async function loadFeeds(api: ReturnType<typeof browserClient>): Promise<Preview[]> {
  const summaries = await api.getFeedSummaries();
  const now = Date.now();
  return summaries.map(({ feed, items }) => ({
    feed, latest: items[0] ?? null, stale: !!items[0] && isStale(feed, items[0], now),
    trend: feedSamples(items, feed.intervalSeconds, feed),
  }));
}

export const ranges = [
  { label: "1H", hours: 1, minutes: 1 }, { label: "24H", hours: 24, minutes: 10 },
  { label: "7D", hours: 168, minutes: 60 }, { label: "30D", hours: 720, minutes: 240 },
] as const;

export async function loadHistory(api: ReturnType<typeof browserClient>, hash: Hash, selected?: string) {
  const range = ranges.find(item => item.label === selected) ?? ranges[1];
  const to = Date.now() + 1;
  const query = { from: to - range.hours * 3_600_000, to, limit: 100 };
  const bucket = range.minutes * 60_000;
  const [page, series] = await Promise.all([
    api.getFeedHistory(hash, query),
    loadSeries(api, hash, query.from, to, bucket),
  ]);
  return { ...page, query, range: range.label, bucket, series };
}

export type FeedHistory = Awaited<ReturnType<typeof loadHistory>>;

export async function loadReadings(api: ReturnType<typeof browserClient>, hash: Hash, selected?: string) {
  const history = await loadHistory(api, hash, selected);
  // A feed can still have a last known value outside the selected window.
  const latest = history.items[0] ?? await latestValue(api, hash);
  return { latest, history };
}

export async function loadFeedDetail(api: ReturnType<typeof browserClient>, feed: TrackedFeed, selected?: string) {
  const [policy, readings] = await Promise.all([
    api.getPolicy(feed.policyHash),
    loadReadings(api, feed.policyHash, selected),
  ]);
  return { feed, policy, ...readings };
}
