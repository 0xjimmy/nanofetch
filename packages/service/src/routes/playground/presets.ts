import { canonicalJson, type Policy, type TrackedFeed } from "@nanofetch/sdk";
import { catalog } from "../../catalog";

export type MarketProvider = "Lighter" | "Binance" | "Hyperliquid";
export type MarketKind = "perp" | "spot";

export interface MarketSpec {
  provider: MarketProvider;
  market: MarketKind;
  symbol: string;
  priceType: string;
}

export interface MarketPreset extends MarketSpec {
  id: string;
  label: string;
  category: TrackedFeed["category"];
  policy: Policy;
}

const LIGHTER_PERP_MARKET_IDS: Readonly<Record<string, number>> = {
  ETH: 0, BTC: 1, SOL: 2, DOGE: 3, WIF: 5, XRP: 7, LINK: 8, AVAX: 9, NEAR: 10, SUI: 16,
  HYPE: 24, BNB: 25, AAVE: 27, UNI: 30, LTC: 35, ADA: 39, ARB: 50, ZEC: 90, XAU: 92,
  XAG: 93, EUR: 96, GBP: 97, JPY: 98, AUD: 106, NVDA: 110, TSLA: 112, AAPL: 113,
  AMZN: 114, MSFT: 115, GOOGL: 116, XLM: 119, SPY: 128, QQQ: 129, WTI: 145, BRENTOIL: 159,
};
const lighterSymbols = new Map(Object.entries(LIGHTER_PERP_MARKET_IDS).map(([symbol, id]) => [id, symbol]));

const fxSymbols = new Set(["EUR", "GBP", "JPY", "AUD"]);
const stockSymbols = new Set(["AAPL", "MSFT", "NVDA", "TSLA", "AMZN", "GOOGL", "SPY", "QQQ"]);
const commoditySymbols = new Set(["XAU", "XAG", "WTI", "BRENT", "BRENTOIL"]);

const book = ["last", "bid", "ask"] as const;
const futures = ["mark", "index", ...book] as const;

export const MARKET_VENUES = [
  { id: "Lighter:perp", provider: "Lighter", market: "perp", label: "Lighter", prices: futures },
  { id: "Binance:perp", provider: "Binance", market: "perp", label: "Binance Perp", prices: futures },
  { id: "Binance:spot", provider: "Binance", market: "spot", label: "Binance Spot", prices: book },
  { id: "Hyperliquid:perp", provider: "Hyperliquid", market: "perp", label: "Hyperliquid Perp", prices: ["mark", "oracle", ...book] },
  { id: "Hyperliquid:spot", provider: "Hyperliquid", market: "spot", label: "Hyperliquid Spot", prices: book },
] as const;

export type MarketVenue = typeof MARKET_VENUES[number];
type Price = MarketVenue["prices"][number];

const quoteSuffix = /^([A-Z0-9]{2,}?)(USDT|USDC|FDUSD|BUSD|USD)$/;

function baseTicker(raw: string) {
  const clean = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  return quoteSuffix.exec(clean)?.[1] ?? clean;
}

export function marketCategory(symbol: string): TrackedFeed["category"] {
  const base = baseTicker(symbol);
  if (fxSymbols.has(base)) return "FX";
  if (stockSymbols.has(base)) return "Stocks";
  if (commoditySymbols.has(base)) return "Commodities";
  return "Crypto";
}

function freshness(path: string) {
  return [`uint64(${path}) <= observedAtMs + 1000`, `observedAtMs <= uint64(${path}) + 60000`];
}

function pricePolicy(price: Price, url: string, path: string, requires: string[], body?: string,
  bindings: Record<string, string> = {}, maxBodyBytes = 65_536): Policy {
  return {
    version: 1,
    transport: {
      method: body ? "POST" : "GET", url, ...(body && { body }), pqHybridTls: false,
      maxHeaderBytes: 16_384, maxBodyBytes, timeoutMs: 10_000,
    },
    program: {
      dslVersion: 1, bindings, requires,
      outputs: [{ name: price + "Price", type: "uint128", expr: `uint128(decimal(${path}) * 10**8)` }],
    },
    time: { maxRequestDurationMs: 10_000 },
  };
}

function binance(symbol: string, market: MarketKind, price: Price) {
  const spot = "https://data-api.binance.vision/api/v3/";
  const fapi = "https://fapi.binance.com/fapi/";
  const requires = [`$.symbol == "${symbol}"`];
  const query = "?symbol=" + symbol;
  if (market === "spot" && price === "last") {
    return pricePolicy(price, spot + "trades" + query + "&limit=1", "$[0].price", freshness("$[0].time"));
  }
  if (market === "perp") requires.push(...freshness("$.time"));
  if (price === "last") return pricePolicy(price, fapi + "v2/ticker/price" + query, "$.price", requires);
  const endpoint = price === "mark" || price === "index" ? "premiumIndex" : "ticker/bookTicker";
  const prefix = market === "spot" ? spot : fapi + "v1/";
  return pricePolicy(price, prefix + endpoint + query, `$.${price}Price`, requires);
}

function hyperliquid(coin: string, price: Price) {
  const url = "https://api.hyperliquid.xyz/info";
  if (price === "mark" || price === "oracle") {
    return pricePolicy(price, url, `ctx.${price}Px`, [], canonicalJson({ type: "metaAndAssetCtxs" }), {
      idx: `find_index($[0].universe, item => item.name == "${coin}")`,
      ctx: "$[1][idx]",
    }, 524_288);
  }
  const trade = price === "last";
  const root = trade ? "$[0]" : "$";
  const path = trade ? "$[0].px" : `$.levels[${price === "bid" ? 0 : 1}][0].px`;
  return pricePolicy(price, url, path, [`${root}.coin == "${coin}"`, ...freshness(root + ".time")],
    canonicalJson({ coin, type: trade ? "recentTrades" : "l2Book" }));
}

function lighter(id: number, price: Price) {
  const url = "https://mainnet.zklighter.elliot.ai/api/v1/orderBook";
  if (price === "bid" || price === "ask") {
    return pricePolicy(price, url + `Orders?market_id=${id}&limit=1`, `$.${price}s[0].price`, []);
  }
  const root = "$.order_book_details[0]";
  const field = price === "last" ? "last_trade_price" : price + "_price";
  return pricePolicy(price, url + "Details?market_id=" + id, root + "." + field, [
    `${root}.market_id == ${id}`, `${root}.market_type == "perp"`, `${root}.status == "active"`,
  ]);
}

function resolveLighterId(raw: string): number | undefined {
  const clean = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (/^\d+$/.test(clean)) {
    const id = Number(clean);
    return Number.isSafeInteger(id) && id >= 0 ? id : undefined;
  }
  const base = quoteSuffix.exec(clean)?.[1] ?? clean;
  if (base === "BRENT") return LIGHTER_PERP_MARKET_IDS.BRENTOIL;
  return LIGHTER_PERP_MARKET_IDS[base];
}

export function venuesForTicker(rawTicker: string): readonly MarketVenue[] {
  const clean = rawTicker.trim().toUpperCase().replace(/[^A-Z0-9/]/g, "");
  if (!clean) return MARKET_VENUES;
  const compact = clean.replace(/\//g, "");
  if (/^\d+$/.test(compact)) return MARKET_VENUES.filter(v => v.provider === "Lighter");
  const base = baseTicker(compact);
  const nonCrypto = fxSymbols.has(base) || stockSymbols.has(base) || commoditySymbols.has(base);
  const hasLighter = resolveLighterId(compact) !== undefined;
  return MARKET_VENUES.filter(v => {
    if (v.provider === "Lighter") return hasLighter;
    return !nonCrypto;
  });
}

export function buildMarketPreset(spec: MarketSpec): MarketPreset | undefined {
  const venue = MARKET_VENUES.find(v => v.provider === spec.provider && v.market === spec.market);
  if (!venue) return;
  const priceType = venue.prices.find(p => p === spec.priceType);
  if (!priceType) return;
  const ticker = spec.symbol.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!ticker || ticker.length > 16) return;
  const pair = quoteSuffix.exec(ticker);
  const base = pair?.[1] ?? ticker;
  if (!base || (!/^\d+$/.test(base) && base.length < 2)) return;

  let symbol = base;
  let label = base + "/USD";
  let policy: Policy;
  if (venue.provider === "Lighter") {
    const id = resolveLighterId(ticker);
    if (id === undefined) return;
    symbol = lighterSymbols.get(id) ?? String(id);
    label = symbol === "JPY" ? "USD/JPY" : (symbol === "BRENTOIL" ? "BRENT" : symbol) + "/USD";
    policy = lighter(id, priceType);
  } else if (/^\d+$/.test(base)) {
    return;
  } else if (venue.provider === "Binance") {
    const quote = pair?.[2] && pair[2] !== "USD" ? pair[2] : "USDT";
    symbol = base + quote;
    label = base + "/" + quote;
    policy = binance(symbol, venue.market, priceType);
  } else {
    if (venue.market === "spot") {
      symbol = base + "/" + (pair?.[2] ?? "USDC");
      label = symbol;
    }
    policy = hyperliquid(symbol, priceType);
  }
  return {
    id: [venue.provider, venue.market, symbol, priceType].join("-").toLowerCase(),
    label: `${venue.provider} ${label} ${venue.market === "perp" ? "perpetual" : "spot"} ${priceType}`,
    category: marketCategory(symbol),
    provider: venue.provider,
    market: venue.market,
    symbol,
    priceType,
    policy,
  };
}

function labelKey(label: string) {
  return label.toLowerCase().replace(/^(binance|hyperliquid|lighter)\s+/, "")
    .replace(/\b(perpetuals?|futures?|perps?)\b/, "perp").replace(/ (trade|price)$/, "").replace(/[^a-z0-9]/g, "");
}

export function findCuratedFeed(feeds: readonly TrackedFeed[], candidate: MarketPreset): TrackedFeed | undefined {
  const target = new URL(candidate.policy.transport.url).hostname + ":" + labelKey(candidate.label);
  return feeds.find(feed => feed.source + ":" + labelKey(feed.label) === target);
}

const catalogByLabel = new Map(catalog.map(entry => [entry.label, entry]));

export function marketSpecForFeed(feed: Pick<TrackedFeed, "label">): MarketSpec | undefined {
  const entry = catalogByLabel.get(feed.label);
  if (!entry) return;
  if (entry.provider !== "Lighter" && entry.provider !== "Binance" && entry.provider !== "Hyperliquid") return;
  const label = entry.label.toLowerCase();
  const market: MarketKind = label.includes("spot") ? "spot" : "perp";
  const priceType = label.includes("mark") ? "mark"
    : label.includes("index") ? "index"
    : label.includes("oracle") ? "oracle"
    : label.includes("bid") ? "bid"
    : label.includes("ask") ? "ask"
    : "last";
  const symbol = entry.provider === "Lighter"
    ? entry.symbol
    : entry.symbol.replace(/(?:SPOT|MARK|HL)$/, "") || "BTC";
  return { provider: entry.provider, market, symbol, priceType };
}

export function matchMarketPresets(query: string, feeds: readonly TrackedFeed[] = []): MarketPreset[] {
  const term = query.trim().toLowerCase();
  if (term.length < 2 || term.includes("://")) return [];
  let venue: MarketProvider | undefined;
  let market: MarketKind | undefined;
  let price: string | undefined;
  const symbols: string[] = [];
  for (const rawToken of term.split(/[\s/,-]+/)) {
    const token = rawToken.trim();
    if (!token) continue;
    if (token === "binance" || token === "bn") venue = "Binance";
    else if (token === "hyperliquid" || token === "hl") venue = "Hyperliquid";
    else if (token === "lighter") venue = "Lighter";
    else if (/^(futures?|perps?|perpetuals?)$/.test(token)) market = "perp";
    else if (token === "spot") market = "spot";
    else if (MARKET_VENUES.some(m => m.prices.some(p => p === token))) price = token;
    else if (/^(usdt|usdc|fdusd|busd|usd)$/.test(token) && symbols.length) {
      const base = symbols.at(-1)!;
      if (quoteSuffix.test(base) || base.length + token.length > 16) return [];
      symbols[symbols.length - 1] = base + token.toUpperCase();
    } else if (/^[a-z0-9]{2,16}$|^\d$/.test(token)) symbols.push(token.toUpperCase());
    else return [];
  }
  if (!venue && !market && !price && !symbols.some(symbol => quoteSuffix.test(symbol))) return [];
  if (!symbols.length && !venue) return [];

  const limit = symbols.length ? 8 : 6;
  const tickers = symbols.length ? symbols : ["BTC", "ETH", "SOL"];
  const curated = new Set(feeds.map(feed => feed.source + ":" + labelKey(feed.label)));
  const matches = new Map<string, MarketPreset>();
  for (const template of MARKET_VENUES) {
    if ((venue && template.provider !== venue) || (market && template.market !== market)) continue;
    for (const type of template.prices) {
      if (price && type !== price) continue;
      for (const ticker of tickers) {
        const item = buildMarketPreset({ provider: template.provider, market: template.market, symbol: ticker, priceType: type });
        if (!item || curated.has(new URL(item.policy.transport.url).hostname + ":" + labelKey(item.label))) continue;
        matches.set(item.id, item);
        if (matches.size === limit) return [...matches.values()];
      }
    }
  }
  return [...matches.values()];
}
