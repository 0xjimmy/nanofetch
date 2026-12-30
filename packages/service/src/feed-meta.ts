import { catalog } from "./catalog";
import { decodeAbi, decodePayload, type Hex, type TrackedFeed } from "@nanofetch/sdk";

export { volumeURL } from "./catalog";

const byLabel = new Map(catalog.map(entry => [entry.label, entry]));

export function sourceName(feed: Pick<TrackedFeed, "label" | "source">): string {
  return byLabel.get(feed.label)?.provider ?? feed.source;
}

export function matchesFeed(feed: TrackedFeed, query: string, category: string) {
  const term = query.trim().toLowerCase();
  if (category !== "All" && feed.category !== category) return false;
  const entry = byLabel.get(feed.label);
  const fields = [
    feed.label, feed.source, feed.category, feed.policyHash, entry?.provider, entry?.symbol, ...(entry?.keywords ?? []),
  ].join(" ").toLowerCase();
  return term.split(/\s+/).every(word => fields.includes(word));
}

export function featuredFeeds(feeds: TrackedFeed[]) {
  const featured = new Map<TrackedFeed["category"], TrackedFeed>();
  for (const feed of feeds) {
    if (!featured.has(feed.category) || feed.label.startsWith("ETH/USD")) featured.set(feed.category, feed);
  }
  return [...featured.values()];
}

export function feedUnit(label: string) {
  return byLabel.get(label)?.unit ?? "";
}

export function formatValue(label: string, value: number) {
  const unit = feedUnit(label);
  const price = ["USD", "USDT", "JPY"].includes(unit);
  const text = value.toLocaleString("en-US", {
    minimumFractionDigits: price ? 2 : 0, maximumFractionDigits: price || !unit ? 8 : 1,
  });
  return unit === "USD" ? "$" + text : unit ? text + " " + unit : text;
}

// Curated V1 policies return one integer. Keep the original ABI word for inspection.
export function feedScale(category: TrackedFeed["category"]) {
  return category === "Weather" ? 10 : category === "Other" ? 1 : 1e8;
}

export function reading(payload: Hex, feed?: TrackedFeed) {
  if (feed?.schema.length === 1) {
    const field = feed.schema[0]!;
    const integer = decodeAbi(feed.schema, payload)[field.name];
    if (typeof integer !== "bigint") throw new Error("Expected an integer feed value.");
    return { value: Number(integer) / feedScale(feed.category), decoded: { [field.name]: String(integer) } };
  }
  const { price, tradeTimeMs } = decodePayload(payload);
  return { value: Number(price) / 1e8, decoded: { price: String(price), tradeTimeMs } };
}
