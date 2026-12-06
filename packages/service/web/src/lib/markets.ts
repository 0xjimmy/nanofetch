import { computeFeedId, validateAndHashPolicy } from "../../../src/protocol/policy.ts";
import type { FeedPolicy, PolicyCatalogEntry } from "../../../src/types.ts";

export type UnifiedMarket = "perp" | "spot";
export type SupportedVenue = "hyperliquid" | "binance" | "lighter";

type MarketFeed = Pick<PolicyCatalogEntry, "name" | "market" | "pair" | "priceType" | "venue">;
export type MarketDraft = Partial<Omit<MarketFeed, "pair">> & { pair?: string | null };

export interface ResolvedMarketSelection {
  source: "catalog" | "dynamic";
  catalogFeed?: PolicyCatalogEntry;
  name: string;
  market: UnifiedMarket;
  pair: string;
  venue: string;
  priceType: string;
  method: "GET" | "POST";
  url: string;
  policy: FeedPolicy;
  policyHash: string;
}

export const TOP_PERP_PRESETS = [
  "BTC", "ETH", "SOL", "XRP", "DOGE", "BNB", "SUI", "HYPE",
  "AVAX", "LINK", "ARB", "AAVE", "NEAR", "ADA", "LTC", "UNI", "WIF",
] as const;

export const TOP_SPOT_PRESETS = [
  "BTC", "ETH", "SOL", "XRP", "BNB", "DOGE", "SUI", "AVAX",
  "LINK", "ARB", "AAVE", "ADA", "LTC", "UNI", "PEPE",
] as const;

export const LIGHTER_PERP_MARKET_IDS: Readonly<Record<string, number>> = {
  ETH: 0,
  BTC: 1,
  SOL: 2,
  DOGE: 3,
  WIF: 5,
  XRP: 7,
  LINK: 8,
  AVAX: 9,
  NEAR: 10,
  SUI: 16,
  HYPE: 24,
  BNB: 25,
  AAVE: 27,
  UNI: 30,
  LTC: 35,
  ADA: 39,
  ARB: 50,
  ZEC: 90,
  XAU: 92,
  NVDA: 110,
  TSLA: 112,
  AAPL: 113,
  AMZN: 114,
  GOOGL: 116,
  SPY: 128,
  QQQ: 129,
};

export const VENUE_PRICES: Record<UnifiedMarket, Partial<Record<SupportedVenue, readonly string[]>>> = {
  perp: {
    hyperliquid: ["mark", "oracle", "last", "bid", "ask"],
    binance: ["mark", "index", "last", "bid", "ask"],
    lighter: ["mark", "index", "last", "bid", "ask"],
  },
  spot: {
    binance: ["last", "bid", "ask"],
    hyperliquid: ["last", "bid", "ask"],
  },
};

export function normalizeMarketType(value: string): UnifiedMarket | string {
  const lower = value.trim().toLowerCase();
  if (lower === "futures" || lower === "perp" || lower === "perpetual" || lower === "perpetuals") {
    return "perp";
  }
  if (lower === "spot") return "spot";
  return lower;
}

export function normalizeSymbolInput(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9/@_-]/g, "");
}

function baseAssetFromPair(pair: string): string {
  const clean = normalizeSymbolInput(pair);
  for (const quote of ["USDT", "USDC", "FDUSD", "BUSD", "USD"]) {
    if (clean.length > quote.length && clean.endsWith(quote)) {
      return clean.slice(0, -quote.length);
    }
  }
  return clean.split("/")[0] ?? clean;
}

function binanceSymbol(rawSymbol: string): string {
  const clean = normalizeSymbolInput(rawSymbol).replace(/[^A-Z0-9]/g, "");
  if (!clean) return "BTCUSDT";
  for (const quote of ["USDT", "USDC", "FDUSD", "BUSD", "BTC", "ETH", "BNB"]) {
    if (clean.length > quote.length && clean.endsWith(quote)) {
      return clean;
    }
  }
  return `${clean}USDT`;
}

function slugPart(raw: string): string {
  const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "asset";
}

export function resolveLighterMarketId(symbolInput: string): { id: number; label: string } | undefined {
  const clean = normalizeSymbolInput(symbolInput).replace(/^#/, "");
  if (/^\d+$/.test(clean)) {
    const id = Number(clean);
    if (Number.isSafeInteger(id) && id >= 0) {
      const known = Object.entries(LIGHTER_PERP_MARKET_IDS).find(([, marketId]) => marketId === id)?.[0];
      return { id, label: known ?? `MKT-${id}` };
    }
    return undefined;
  }
  const base = baseAssetFromPair(clean);
  const id = LIGHTER_PERP_MARKET_IDS[base];
  return id !== undefined ? { id, label: base } : undefined;
}

export function presetSymbolsFor(market: UnifiedMarket): readonly string[] {
  return market === "spot" ? TOP_SPOT_PRESETS : TOP_PERP_PRESETS;
}

export function venuesForMarket(market: UnifiedMarket, symbol?: string): SupportedVenue[] {
  const baseVenues = Object.keys(VENUE_PRICES[market]) as SupportedVenue[];
  if (market !== "perp" || !symbol) return baseVenues;
  return baseVenues.filter((venue) => venue !== "lighter" || resolveLighterMarketId(symbol) !== undefined);
}

export function priceTypesFor(market: UnifiedMarket, venue: SupportedVenue): readonly string[] {
  return VENUE_PRICES[market][venue] ?? [];
}

function unique(values: string[]) {
  return Array.from(new Set(values));
}

function select(values: string[], requested?: string) {
  return requested !== undefined && values.includes(requested) ? requested : values[0];
}

export function marketOptions<T extends MarketFeed>(catalog: readonly T[], draft: MarketDraft) {
  const normalized = catalog.map((item) => ({ ...item, _market: normalizeMarketType(item.market) }));
  const markets = unique(normalized.map(({ _market }) => _market)).sort();
  const requestedMarket = draft.market ? normalizeMarketType(draft.market) : undefined;
  const market = select(markets, requestedMarket);
  const inMarket = normalized.filter((feed) => feed._market === market);
  const pairs = unique(inMarket.map(({ pair }) => pair)).sort();
  const pair = draft.pair === null ? undefined : select(pairs, draft.pair);
  const inPair = inMarket.filter((feed) => feed.pair === pair);
  const availablePrices = unique(inPair.map(({ priceType }) => priceType));
  const preferredPrices = ["mark", "last", "bid", "ask", "index", "oracle"];
  const prices = [
    ...preferredPrices.filter((price) => availablePrices.includes(price)),
    ...availablePrices.filter((price) => !preferredPrices.includes(price)).sort(),
  ];
  const priceType = select(prices, draft.priceType);
  const atPrice = inPair.filter((feed) => feed.priceType === priceType);
  const venues = unique(atPrice.map(({ venue }) => venue)).sort();
  const venue = select(venues, draft.venue);
  const feeds = atPrice.filter((feed) => feed.venue === venue);
  const matched = feeds.find(({ name }) => name === draft.name) ?? feeds[0];
  const feed = matched ? catalog.find((item) => item.name === matched.name) : undefined;
  return { markets, market, pairs, pair, prices, priceType, venues, venue, feeds: feeds.map((f) => catalog.find((item) => item.name === f.name)!).filter(Boolean), feed };
}

export function marketLabel(value: string) {
  const lower = value.trim().toLowerCase();
  if (lower === "perp" || lower === "futures") return "Perpetuals";
  if (lower === "spot") return "Spot";
  if (lower === "hyperliquid") return "Hyperliquid";
  if (lower === "binance") return "Binance";
  if (lower === "lighter") return "Lighter";
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : "Unspecified";
}

export function findMatchingCatalogFeed(
  catalog: readonly PolicyCatalogEntry[],
  params: { market: UnifiedMarket; symbol: string; venue: SupportedVenue; priceType: string },
): PolicyCatalogEntry | undefined {
  const wantedBase = baseAssetFromPair(params.symbol).toLowerCase();
  const wantedBinance = binanceSymbol(params.symbol).toLowerCase();
  return catalog.find((entry) => {
    if (normalizeMarketType(entry.market) !== params.market) return false;
    if (entry.venue.toLowerCase() !== params.venue) return false;
    if (entry.priceType.toLowerCase() !== params.priceType.toLowerCase()) return false;
    const entryPair = entry.pair.toLowerCase();
    return entryPair === wantedBase || entryPair === wantedBinance || baseAssetFromPair(entry.pair).toLowerCase() === wantedBase;
  });
}

function buildDynamicPolicyDraft(params: {
  market: UnifiedMarket;
  symbol: string;
  venue: SupportedVenue;
  priceType: string;
}): { policy: Omit<FeedPolicy, "feedId">; displayPair: string } {
  const { market, venue, priceType } = params;
  const cleanSymbol = normalizeSymbolInput(params.symbol);
  if (!cleanSymbol) {
    throw new Error("Enter a market symbol (for example BTC, ETH, SOL).");
  }

  if (venue === "binance" && market === "spot") {
    const sym = binanceSymbol(cleanSymbol);
    const name = `binance-spot-${slugPart(sym)}-${slugPart(priceType)}`.slice(0, 64);
    if (priceType === "last") {
      return {
        displayPair: sym,
        policy: {
          version: 1,
          name,
          request: { method: "GET", url: `https://api.binance.com/api/v3/trades?symbol=${sym}&limit=1` },
          extract: { trade: "select_one($)" },
          output: [{ name: "lastPrice", type: "u128", scale: 8, expr: "dec(trade.price, 8)" }],
          time: { mode: "event", sourceTimestampExpr: "trade.time", sourceTimestampUnit: "ms", maxSourceAgeMs: 60000, maxRequestDurationMs: 10000 },
        },
      };
    }
    const field = priceType === "ask" ? "askPrice" : "bidPrice";
    return {
      displayPair: sym,
      policy: {
        version: 1,
        name,
        request: { method: "GET", url: `https://api.binance.com/api/v3/ticker/bookTicker?symbol=${sym}` },
        output: [
          { name: "symbol", type: "utf8", maxLen: 16, expr: "$.symbol" },
          { name: field, type: "u128", scale: 8, expr: `dec($.${field}, 8)` },
        ],
        time: { mode: "fetch", maxRequestDurationMs: 10000 },
      },
    };
  }

  if (venue === "binance" && market === "perp") {
    const sym = binanceSymbol(cleanSymbol);
    const name = `binance-perp-${slugPart(sym)}-${slugPart(priceType)}`.slice(0, 64);
    if (priceType === "mark" || priceType === "index") {
      const field = priceType === "index" ? "indexPrice" : "markPrice";
      return {
        displayPair: sym,
        policy: {
          version: 1,
          name,
          request: { method: "GET", url: `https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${sym}` },
          output: [
            { name: "symbol", type: "utf8", maxLen: 16, expr: "$.symbol" },
            { name: field, type: "u128", scale: 8, expr: `dec($.${field}, 8)` },
          ],
          time: { mode: "event", sourceTimestampExpr: "$.time", sourceTimestampUnit: "ms", maxSourceAgeMs: 60000, maxRequestDurationMs: 10000 },
        },
      };
    }
    if (priceType === "last") {
      return {
        displayPair: sym,
        policy: {
          version: 1,
          name,
          request: { method: "GET", url: `https://fapi.binance.com/fapi/v2/ticker/price?symbol=${sym}` },
          output: [
            { name: "symbol", type: "utf8", maxLen: 16, expr: "$.symbol" },
            { name: "lastPrice", type: "u128", scale: 8, expr: "dec($.price, 8)" },
          ],
          time: { mode: "event", sourceTimestampExpr: "$.time", sourceTimestampUnit: "ms", maxSourceAgeMs: 60000, maxRequestDurationMs: 10000 },
        },
      };
    }
    const field = priceType === "ask" ? "askPrice" : "bidPrice";
    return {
      displayPair: sym,
      policy: {
        version: 1,
        name,
        request: { method: "GET", url: `https://fapi.binance.com/fapi/v1/ticker/bookTicker?symbol=${sym}` },
        output: [
          { name: "symbol", type: "utf8", maxLen: 16, expr: "$.symbol" },
          { name: field, type: "u128", scale: 8, expr: `dec($.${field}, 8)` },
        ],
        time: { mode: "event", sourceTimestampExpr: "$.time", sourceTimestampUnit: "ms", maxSourceAgeMs: 60000, maxRequestDurationMs: 10000 },
      },
    };
  }

  if (venue === "hyperliquid") {
    const coin = market === "spot" ? cleanSymbol : baseAssetFromPair(cleanSymbol);
    const name = `hyperliquid-${market}-${slugPart(coin)}-${slugPart(priceType)}`.slice(0, 64);
    const headers = { "content-type": ["application/json"] };
    if (market === "perp" && (priceType === "mark" || priceType === "oracle")) {
      const exprField = priceType === "oracle" ? "oraclePx" : "markPx";
      const outName = priceType === "oracle" ? "oraclePrice" : "markPrice";
      return {
        displayPair: coin,
        policy: {
          version: 1,
          name,
          request: { method: "POST", url: "https://api.hyperliquid.xyz/info", headers, body: { type: "metaAndAssetCtxs" } },
          extract: {
            idx: `find_index($.0.universe, .name == "${coin}")`,
            ctx: "$.1[idx]",
          },
          output: [{ name: outName, type: "u128", scale: 8, expr: `dec(ctx.${exprField}, 8)` }],
          time: { mode: "fetch", maxRequestDurationMs: 10000 },
        },
      };
    }
    if (priceType === "last") {
      return {
        displayPair: coin,
        policy: {
          version: 1,
          name,
          request: { method: "POST", url: "https://api.hyperliquid.xyz/info", headers, body: { type: "recentTrades", coin } },
          output: [
            { name: "symbol", type: "utf8", maxLen: 16, expr: "$[0].coin" },
            { name: "lastPrice", type: "u128", scale: 8, expr: "dec($[0].px, 8)" },
          ],
          time: { mode: "event", sourceTimestampExpr: "$[0].time", sourceTimestampUnit: "ms", maxSourceAgeMs: 60000, maxRequestDurationMs: 10000 },
        },
      };
    }
    const side = priceType === "ask" ? 1 : 0;
    const outName = priceType === "ask" ? "askPrice" : "bidPrice";
    return {
      displayPair: coin,
      policy: {
        version: 1,
        name,
        request: { method: "POST", url: "https://api.hyperliquid.xyz/info", headers, body: { type: "l2Book", coin } },
        output: [
          { name: "symbol", type: "utf8", maxLen: 16, expr: "$.coin" },
          { name: outName, type: "u128", scale: 8, expr: `dec($.levels[${side}][0].px, 8)` },
        ],
        time: { mode: "event", sourceTimestampExpr: "$.time", sourceTimestampUnit: "ms", maxSourceAgeMs: 60000, maxRequestDurationMs: 10000 },
      },
    };
  }

  if (venue === "lighter" && market === "perp") {
    const lighter = resolveLighterMarketId(cleanSymbol);
    if (!lighter) {
      throw new Error(`Lighter requires a known preset symbol or numeric market ID (for example BTC, ETH, SOL, or 110).`);
    }
    const name = `lighter-perp-${slugPart(lighter.label)}-${slugPart(priceType)}`.slice(0, 64);
    if (priceType === "bid" || priceType === "ask") {
      const bookField = priceType === "ask" ? "asks" : "bids";
      const outName = priceType === "ask" ? "askPrice" : "bidPrice";
      return {
        displayPair: lighter.label,
        policy: {
          version: 1,
          name,
          request: { method: "GET", url: `https://mainnet.zklighter.elliot.ai/api/v1/orderBookOrders?market_id=${lighter.id}&limit=1` },
          output: [{ name: outName, type: "u128", scale: 8, expr: `dec(select_one($.${bookField}).price, 8)` }],
          time: { mode: "fetch", maxRequestDurationMs: 10000 },
        },
      };
    }
    const detailMap: Record<string, { field: string; out: string }> = {
      mark: { field: "mark_price", out: "markPrice" },
      index: { field: "index_price", out: "indexPrice" },
      last: { field: "last_trade_price", out: "lastPrice" },
    };
    const chosen = detailMap[priceType] ?? detailMap["mark"]!;
    return {
      displayPair: lighter.label,
      policy: {
        version: 1,
        name,
        request: { method: "GET", url: `https://mainnet.zklighter.elliot.ai/api/v1/orderBookDetails?market_id=${lighter.id}` },
        extract: {
          idx: `find_index($.order_book_details, .market_id == ${lighter.id})`,
          market: "$.order_book_details[idx]",
        },
        output: [
          { name: "symbol", type: "utf8", maxLen: 16, expr: "market.symbol" },
          { name: chosen.out, type: "u128", scale: 8, expr: `dec(market.${chosen.field}, 8)` },
        ],
        time: { mode: "fetch", maxRequestDurationMs: 10000 },
      },
    };
  }

  throw new Error(`Unsupported market combination: ${venue} ${market} ${priceType}.`);
}

export async function resolveMarketSelection(
  catalog: readonly PolicyCatalogEntry[],
  params: { market: UnifiedMarket; symbol: string; venue: SupportedVenue; priceType: string },
): Promise<ResolvedMarketSelection> {
  const existing = findMatchingCatalogFeed(catalog, params);
  if (existing) {
    return {
      source: "catalog",
      catalogFeed: existing,
      name: existing.name,
      market: normalizeMarketType(existing.market) as UnifiedMarket,
      pair: existing.pair.toUpperCase(),
      venue: existing.venue,
      priceType: existing.priceType,
      method: existing.method,
      url: existing.url,
      policy: existing.policy,
      policyHash: existing.policyHash,
    };
  }
  const { policy: draft, displayPair } = buildDynamicPolicyDraft(params);
  const feedId = await computeFeedId(draft.name);
  const { policy, policyHash } = await validateAndHashPolicy({ ...draft, feedId });
  return {
    source: "dynamic",
    name: policy.name,
    market: params.market,
    pair: displayPair,
    venue: params.venue,
    priceType: params.priceType,
    method: policy.request.method,
    url: policy.request.url,
    policy,
    policyHash,
  };
}
