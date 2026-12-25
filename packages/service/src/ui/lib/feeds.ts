import type { TrackedFeed } from "@nanofetch/sdk";

export const volumeURL = "https://api.exchange.coinbase.com/products/ETH-USD/stats";

export function matchesFeed(feed: TrackedFeed, query: string, category: string) {
  const term = query.trim().toLowerCase();
  return (category === "All" || feed.category === category) &&
    [feed.label, feed.source, feed.category, feed.policyHash].some(value => value.toLowerCase().includes(term));
}

export function featuredFeeds(feeds: TrackedFeed[]) {
  const featured = new Map<TrackedFeed["category"], TrackedFeed>();
  for (const feed of feeds) {
    if (!featured.has(feed.category) || feed.label === "ETH/USD") featured.set(feed.category, feed);
  }
  return [...featured.values()];
}

export function feedUnit(feed?: TrackedFeed) {
  if (feed?.category === "Weather") return "°C";
  if (feed?.category === "Other") return feed.label === "GitHub Stars" ? "stars" : "—";
  return "USD";
}
