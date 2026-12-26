import { byLabel } from "../../feed-meta";
import type { TrackedFeed } from "@nanofetch/sdk";

export { volumeURL } from "../../catalog";

export function matchesFeed(feed: TrackedFeed, query: string, category: string) {
  const term = query.trim().toLowerCase();
  if (category !== "All" && feed.category !== category) return false;
  const entry = byLabel.get(feed.label);
  const fields = [feed.label, feed.source, feed.category, feed.policyHash, entry?.symbol, ...(entry?.keywords ?? [])].join(" ").toLowerCase();
  return term.split(/\s+/).every(word => fields.includes(word));
}

export function featuredFeeds(feeds: TrackedFeed[]) {
  const featured = new Map<TrackedFeed["category"], TrackedFeed>();
  for (const feed of feeds) {
    if (!featured.has(feed.category) || feed.label.startsWith("ETH/USD")) featured.set(feed.category, feed);
  }
  return [...featured.values()];
}
