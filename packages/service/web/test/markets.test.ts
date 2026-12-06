import { describe, expect, it } from "vitest";
import { getPolicyCatalog } from "../../src/protocol/catalog.ts";
import { parseCustomCaPem } from "../src/lib/ca.ts";
import {
  marketLabel,
  marketOptions,
  normalizeMarketType,
  presetSymbolsFor,
  resolveLighterMarketId,
  resolveMarketSelection,
} from "../src/lib/markets.ts";

const catalog = [
  { name: "spot-btc-last", market: "spot", pair: "btc", priceType: "last", venue: "binance" },
  { name: "futures-btc-mark", market: "futures", pair: "btc", priceType: "mark", venue: "binance" },
  { name: "perp-btc-mark", market: "perp", pair: "btc", priceType: "mark", venue: "hyperliquid" },
  { name: "perp-btc-mark-lighter", market: "perp", pair: "btc", priceType: "mark", venue: "lighter" },
  { name: "perp-eth-index", market: "perp", pair: "eth", priceType: "index", venue: "lighter" },
];

describe("market picker", () => {
  it("combines futures and perp into a single Perpetuals market type", () => {
    expect(normalizeMarketType("futures")).toBe("perp");
    expect(normalizeMarketType("perp")).toBe("perp");
    expect(marketLabel("perp")).toBe("Perpetuals");
    expect(marketLabel("futures")).toBe("Perpetuals");
    expect(marketLabel("spot")).toBe("Spot");

    const choice = marketOptions(catalog, { market: "perp", pair: "btc", priceType: "mark", venue: "binance" });
    expect(choice.markets).toEqual(["perp", "spot"]);
    expect(choice.venues).toEqual(["binance", "hyperliquid", "lighter"]);
    expect(choice.feed?.name).toBe("futures-btc-mark");
  });

  it("keeps the exact selected feed when it is available", () => {
    const selected = catalog[3]!;
    expect(marketOptions(catalog, selected).feed).toBe(selected);
  });

  it("does not produce a request when the pair is cleared or the catalog is empty", () => {
    expect(marketOptions(catalog, { market: "perp", pair: null }).feed).toBeUndefined();
    expect(marketOptions([], {}).feed).toBeUndefined();
  });

  it("provides curated presets for Perpetuals and Spot and resolves Lighter market IDs", () => {
    expect(presetSymbolsFor("perp")).toContain("BTC");
    expect(presetSymbolsFor("perp")).toContain("ETH");
    expect(presetSymbolsFor("perp")).toContain("SOL");
    expect(presetSymbolsFor("perp")).toContain("HYPE");
    expect(presetSymbolsFor("spot")).toContain("PEPE");
    expect(resolveLighterMarketId("ETH")).toEqual({ id: 0, label: "ETH" });
    expect(resolveLighterMarketId("BTC")).toEqual({ id: 1, label: "BTC" });
    expect(resolveLighterMarketId("110")).toEqual({ id: 110, label: "NVDA" });
  });

  it("uses catalog feeds when matched and builds valid inline policies for arbitrary symbols", async () => {
    const bundledCatalog = await getPolicyCatalog();
    const btcCatalog = await resolveMarketSelection(bundledCatalog, {
      market: "perp",
      symbol: "BTC",
      venue: "binance",
      priceType: "mark",
    });
    expect(btcCatalog.source).toBe("catalog");
    expect(btcCatalog.name).toBe("binance-futures-btcusdt-mark");

    const ethHl = await resolveMarketSelection(bundledCatalog, {
      market: "perp",
      symbol: "ETH",
      venue: "hyperliquid",
      priceType: "mark",
    });
    expect(ethHl.source).toBe("dynamic");
    expect(ethHl.name).toBe("hyperliquid-perp-eth-mark");
    expect(ethHl.policy.extract?.["idx"]).toContain('"ETH"');
    expect(ethHl.policyHash).toMatch(/^[0-9a-f]{64}$/);

    const solBinanceSpot = await resolveMarketSelection(bundledCatalog, {
      market: "spot",
      symbol: "SOL",
      venue: "binance",
      priceType: "last",
    });
    expect(solBinanceSpot.source).toBe("dynamic");
    expect(solBinanceSpot.url).toBe("https://api.binance.com/api/v3/trades?symbol=SOLUSDT&limit=1");

    const customLighter = await resolveMarketSelection(bundledCatalog, {
      market: "perp",
      symbol: "110",
      venue: "lighter",
      priceType: "mark",
    });
    expect(customLighter.source).toBe("dynamic");
    expect(customLighter.url).toBe("https://mainnet.zklighter.elliot.ai/api/v1/orderBookDetails?market_id=110");
  });

  it("validates and hashes uploaded custom CA PEM bundles", async () => {
    const samplePem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
    const parsed = await parseCustomCaPem(samplePem);
    expect(parsed.certCount).toBe(1);
    expect(parsed.sha256).toMatch(/^[0-9a-f]{64}$/);
    await expect(parseCustomCaPem("not a pem")).rejects.toThrow(/CERTIFICATE/);
  });
});
