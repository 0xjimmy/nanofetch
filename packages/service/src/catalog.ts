import { canonicalJson, hashPolicy, type Policy, type TrackedFeed } from "@nanofetch/sdk";

export interface CatalogEntry {
  symbol: string;
  label: string;
  provider: string;
  category: TrackedFeed["category"];
  intervalSeconds: number;
  policy: Policy;
  unit: string;
  keywords: string[];
  /** A partial response for tests and local development only. */
  example: unknown;
}

type Output = Policy["program"]["outputs"][number];

function policy(url: string, output: Output, requires: string[] = [], headers?: Policy["transport"]["headers"]): Policy {
  return {
    version: 1,
    transport: {
      method: "GET", url, ...(headers && { headers }), pqHybridTls: false,
      maxHeaderBytes: 16_384, maxBodyBytes: 65_536, timeoutMs: 10_000,
    },
    program: { dslVersion: 1, bindings: {}, requires, outputs: [output] },
    time: { maxRequestDurationMs: 10_000 },
  };
}

function price(name: string, path: string): Output {
  return { name, type: "uint128", expr: `uint128(decimal(${path}) * 10**8)` };
}

interface Market {
  symbol: string;
  name: string;
  id: number;
  mark: string;
  pair?: "EUR/USD" | "GBP/USD" | "USD/JPY" | "AUD/USD";
  marketSymbol?: string;
}

function perpetuals(category: "Crypto" | "FX" | "Stocks" | "Commodities", markets: Market[]): CatalogEntry[] {
  return markets.map(({ symbol, name, id, mark, pair, marketSymbol }) => {
    const market = marketSymbol ?? pair?.replace("/", "") ?? symbol;
    const path = "$.order_book_details[0]";
    return {
      symbol, label: `${pair ?? symbol + "/USD"} perpetual mark`, category,
      intervalSeconds: category === "Crypto" ? 10 : category === "FX" ? 30 : 60,
      provider: "Lighter", unit: pair === "USD/JPY" ? "JPY" : "USD",
      keywords: [name, market, "perp", "mark price"],
      policy: policy(
        `https://mainnet.zklighter.elliot.ai/api/v1/orderBookDetails?market_id=${id}`,
        price("markPrice", path + ".mark_price"),
        [`${path}.market_id == ${id}`, `${path}.symbol == "${market}"`, `${path}.market_type == "perp"`, `${path}.status == "active"`],
      ),
      example: {
        order_book_details: [{ market_id: id, symbol: market, market_type: "perp", status: "active", mark_price: mark }],
      },
    };
  });
}

function weather(symbol: string, city: string, latitude: string, longitude: string, temperature: number): CatalogEntry {
  return {
    symbol, label: city + " temperature", category: "Weather", intervalSeconds: 900,
    provider: "Open-Meteo", unit: "°C", keywords: [city, "air temperature", "Celsius"],
    policy: policy(
      `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}&current=temperature_2m`,
      { name: "temperature", type: "int32", expr: "int32(decimal($.current.temperature_2m) * 10**1)" },
      ['$.current_units.temperature_2m == "°C"'],
    ),
    example: { current_units: { temperature_2m: "°C" }, current: { temperature_2m: temperature } },
  };
}

function block(chain: "ETH" | "BTC", name: string, height: number): CatalogEntry {
  return {
    symbol: chain + "BLOCK", label: name + " block height", category: "Other", intervalSeconds: 900,
    provider: "BlockCypher", unit: "blocks", keywords: [chain, "mainnet"],
    policy: policy(
      `https://api.blockcypher.com/v1/${chain.toLowerCase()}/main`,
      { name: "height", type: "uint64", expr: "uint64($.height)" },
      [`$.name == "${chain}.main"`],
    ),
    example: { name: chain + ".main", height },
  };
}

function freshness(path: string) {
  return [`uint64(${path}) <= observedAtMs + 1000`, `observedAtMs <= uint64(${path}) + 60000`];
}

const trades = policy("https://api.hyperliquid.xyz/info", price("lastPrice", "$[0].px"),
  ['$[0].coin == "BTC"', ...freshness("$[0].time")]);

export const catalog: CatalogEntry[] = [
  ...perpetuals("Crypto", [
    { symbol: "BTC", name: "Bitcoin", id: 1, mark: "50039.1" },
    { symbol: "ETH", name: "Ethereum", id: 0, mark: "1593.19" },
    { symbol: "SOL", name: "Solana", id: 2, mark: "61.512" },
    { symbol: "BNB", name: "Binance Coin", id: 25, mark: "468.4751" },
  ]),
  ...perpetuals("FX", [
    { symbol: "EUR", name: "Euro", pair: "EUR/USD", id: 96, mark: "1.07193" },
    { symbol: "GBP", name: "British pound", pair: "GBP/USD", id: 97, mark: "1.27914" },
    { symbol: "JPY", name: "Japanese yen", pair: "USD/JPY", id: 98, mark: "161.596" },
    { symbol: "AUD", name: "Australian dollar", pair: "AUD/USD", id: 106, mark: "0.65243" },
  ]),
  ...perpetuals("Stocks", [
    { symbol: "AAPL", name: "Apple", id: 113, mark: "344.745" },
    { symbol: "MSFT", name: "Microsoft", id: 115, mark: "464.76" },
    { symbol: "NVDA", name: "Nvidia", id: 110, mark: "140.034" },
    { symbol: "TSLA", name: "Tesla", id: 112, mark: "392.09" },
  ]),
  ...perpetuals("Commodities", [
    { symbol: "XAU", name: "Gold", id: 92, mark: "3643.88" },
    { symbol: "XAG", name: "Silver", id: 93, mark: "42.7359" },
    { symbol: "WTI", name: "West Texas Intermediate crude oil", id: 145, mark: "81.045" },
    { symbol: "BRENT", name: "Brent crude oil", marketSymbol: "BRENTOIL", id: 159, mark: "88.29" },
  ]),
  weather("NYC", "New York", "40.7128", "-74.0060", -2.4),
  weather("LON", "London", "51.5074", "-0.1278", 12.6),
  weather("TYO", "Tokyo", "35.6762", "139.6503", 5.2),
  weather("AKL", "Auckland", "-36.8485", "174.7633", 25),
  {
    symbol: "GITHUB", label: "Bitcoin Core GitHub stars", category: "Other", intervalSeconds: 600,
    provider: "GitHub", unit: "stars", keywords: ["bitcoin/bitcoin", "stargazers"],
    policy: policy("https://api.github.com/repos/bitcoin/bitcoin",
      { name: "stars", type: "uint64", expr: "uint64($.stargazers_count)" }, [], [{ k: "user-agent", v: "NanoFetch" }]),
    example: { stargazers_count: 92_541 },
  },
  block("ETH", "Ethereum", 26_710_551),
  {
    symbol: "USGS", label: "Earthquakes in the past hour", category: "Other", intervalSeconds: 300,
    provider: "USGS", unit: "earthquakes", keywords: ["seismic", "worldwide"],
    policy: policy("https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_hour.geojson",
      { name: "count", type: "uint32", expr: "uint32($.metadata.count)" }),
    example: { type: "FeatureCollection", metadata: { count: 8 } },
  },
  block("BTC", "Bitcoin", 981_607),
  {
    symbol: "BTCSPOT", label: "Binance BTC/USDT spot last trade", category: "Crypto", intervalSeconds: 10,
    provider: "Binance", unit: "USDT", keywords: ["Bitcoin", "BTCUSDT", "spot"],
    policy: policy("https://data-api.binance.vision/api/v3/trades?symbol=BTCUSDT&limit=1",
      price("lastPrice", "$[0].price"), freshness("$[0].time")),
    example: [{ price: "50050.00000000", time: 1_800_000_000_000 }],
  },
  {
    symbol: "XLM", label: "Binance XLM/USDT spot last trade", category: "Crypto", intervalSeconds: 3600,
    provider: "Binance", unit: "USDT", keywords: ["Stellar", "Lumens", "XLMUSDT", "spot"],
    policy: policy("https://data-api.binance.vision/api/v3/trades?symbol=XLMUSDT&limit=1",
      price("lastPrice", "$[0].price"), freshness("$[0].time")),
    example: [{ price: "0.25000000", time: 1_800_000_000_000 }],
  },
  {
    symbol: "BTCMARK", label: "Binance BTC/USDT perpetual mark", category: "Crypto", intervalSeconds: 10,
    provider: "Binance", unit: "USDT", keywords: ["Bitcoin", "BTCUSDT", "futures"],
    policy: policy("https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT",
      price("markPrice", "$.markPrice"), ['$.symbol == "BTCUSDT"', ...freshness("$.time")]),
    example: { symbol: "BTCUSDT", markPrice: "50023.60000000", time: 1_800_000_000_000 },
  },
  {
    symbol: "BTCHL", label: "Hyperliquid BTC/USD perpetual last trade", category: "Crypto", intervalSeconds: 10,
    provider: "Hyperliquid", unit: "USD", keywords: ["Bitcoin", "perp", "futures", "recent trades"],
    policy: {
      ...trades,
      transport: { ...trades.transport, method: "POST", body: '{"coin":"BTC","type":"recentTrades"}' },
    },
    example: [{ coin: "BTC", px: "49947.0", time: 1_800_000_000_000 }],
  },
];

export const volumeURL = "https://api.exchange.coinbase.com/products/ETH-USD/stats";
export const previewSources: CatalogEntry[] = [...catalog, {
  symbol: "ETH", label: "Coinbase ETH/USD volume", category: "Crypto", intervalSeconds: 60,
  provider: "Coinbase", unit: "ETH", keywords: ["volume"],
  policy: policy(volumeURL, { name: "volume", type: "string", expr: "$.volume" }),
  example: { volume: "1234.50" },
}];

let cachedFeeds: Promise<TrackedFeed[]> | undefined;

export function catalogFeeds(): Promise<TrackedFeed[]> {
  return cachedFeeds ??= Promise.all(catalog.map(async ({ label, category, intervalSeconds, policy }) => ({
    policyHash: await hashPolicy(policy), label, category, source: new URL(policy.transport.url).hostname,
    schema: policy.program.outputs.map(({ name, type }) => ({ name, type })), intervalSeconds,
  })));
}

export function approvedRequest({ method, url, body, headers }: Policy["transport"]) {
  return previewSources.find(({ policy: { transport } }) => transport.method === method &&
    transport.url === url && transport.body === body && canonicalJson(transport.headers ?? []) === canonicalJson(headers ?? []));
}
