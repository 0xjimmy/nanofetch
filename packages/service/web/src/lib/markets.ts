import type { PolicyCatalogEntry } from "../../../src/types.ts";

type MarketFeed = Pick<PolicyCatalogEntry, "name" | "market" | "pair" | "priceType" | "venue">;

export type MarketDraft = Partial<Omit<MarketFeed, "pair">> & { pair?: string | null };

function unique(values: string[]) {
  return Array.from(new Set(values));
}

function select(values: string[], requested?: string) {
  return requested !== undefined && values.includes(requested) ? requested : values[0];
}

export function marketOptions<T extends MarketFeed>(catalog: readonly T[], draft: MarketDraft) {
  const markets = unique(catalog.map(({ market }) => market)).sort();
  const market = select(markets, draft.market);
  const inMarket = catalog.filter((feed) => feed.market === market);
  const pairs = unique(inMarket.map(({ pair }) => pair)).sort();
  const pair = draft.pair === null ? undefined : select(pairs, draft.pair);
  const inPair = inMarket.filter((feed) => feed.pair === pair);
  const availablePrices = unique(inPair.map(({ priceType }) => priceType));
  const preferredPrices = ["last", "mark", "bid", "ask", "index"];
  const prices = [
    ...preferredPrices.filter((price) => availablePrices.includes(price)),
    ...availablePrices.filter((price) => !preferredPrices.includes(price)).sort(),
  ];
  const priceType = select(prices, draft.priceType);
  const atPrice = inPair.filter((feed) => feed.priceType === priceType);
  const venues = unique(atPrice.map(({ venue }) => venue)).sort();
  const venue = select(venues, draft.venue);
  const feeds = atPrice.filter((feed) => feed.venue === venue);
  const feed = feeds.find(({ name }) => name === draft.name) ?? feeds[0];
  return { markets, market, pairs, pair, prices, priceType, venues, venue, feeds, feed };
}

export function marketLabel(value: string) {
  if (value === "perp") return "Perpetual";
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : "Unspecified";
}
