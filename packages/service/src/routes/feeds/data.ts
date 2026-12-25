import type { browserClient } from "@/layout";
import { decodePayload, NanoFetchError, type PublicFeedValue, type TrackedFeed } from "@nanofetch/sdk";

export type Sample = { time: number; value: number | null };

// History arrives newest first. Keep the first value for each timestamp and
// insert one break per gap, regardless of how long collection stopped.
export function feedSamples(rows: readonly PublicFeedValue[], intervalSeconds: number) {
  const samples: Sample[] = [];
  const interval = intervalSeconds * 1000;
  for (const row of rows) {
    const time = row.observedAtMs;
    const newer = samples.at(-1);
    if (newer?.time === time) continue;
    if (newer && newer.time - time >= 2 * interval) {
      samples.push({ time: time + interval, value: null });
    }
    samples.push({ time, value: Number(decodePayload(row.payload).price) / 1e8 });
  }
  return samples.reverse();
}

async function latestValue(api: ReturnType<typeof browserClient>, hash: string) {
  try {
    return await api.getFeedLatest(hash);
  } catch (error) {
    if (error instanceof NanoFetchError && error.code === "NO_VALUE") return null;
    throw error;
  }
}

type Summary = { feed: TrackedFeed; latest: PublicFeedValue | null };
export type Preview = Summary & { trend: Sample[] };

export async function loadSummaries(api: ReturnType<typeof browserClient>): Promise<Summary[]> {
  const feeds = await api.getFeeds();
  return Promise.all(feeds.map(async feed => ({ feed, latest: await latestValue(api, feed.policyHash) })));
}

export async function loadFeeds(api: ReturnType<typeof browserClient>): Promise<Preview[]> {
  const feeds = await api.getFeeds();
  const to = Date.now() + 1;
  return Promise.all(feeds.map(async feed => {
    const { items } = await api.getFeedHistory(feed.policyHash, { from: 1, to, limit: 48 });
    const trend = feedSamples(items, feed.intervalSeconds);
    return { feed, latest: items[0] ?? null, trend };
  }));
}

export const ranges = [
  { label: "1H", hours: 1 }, { label: "24H", hours: 24 },
  { label: "7D", hours: 168 }, { label: "30D", hours: 720 },
] as const;

export async function loadHistory(api: ReturnType<typeof browserClient>, hash: string, selected?: string) {
  const range = ranges.find(item => item.label === selected) ?? ranges[1];
  const to = Date.now() + 1;
  const query = { from: to - range.hours * 3_600_000, to, limit: 100 };
  const page = await api.getFeedHistory(hash, query);
  return { ...page, query, range: range.label };
}

export type FeedHistory = Awaited<ReturnType<typeof loadHistory>>;

export async function loadFeedDetail(api: ReturnType<typeof browserClient>, feed: TrackedFeed, selected?: string) {
  const [policy, history] = await Promise.all([
    api.getPolicy(feed.policyHash),
    loadHistory(api, feed.policyHash, selected),
  ]);
  // A feed can still have a last known value outside the selected window.
  const latest = history.items[0] ?? await latestValue(api, feed.policyHash);
  return { feed, policy, latest, history };
}
