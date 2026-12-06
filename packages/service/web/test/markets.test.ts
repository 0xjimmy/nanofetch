import { describe, expect, it } from "vitest";
import { marketOptions } from "../src/lib/markets.ts";

const catalog = [
  { name: "spot-btc-last", market: "spot", pair: "btc", priceType: "last", venue: "binance" },
  { name: "perp-btc-mark", market: "perp", pair: "btc", priceType: "mark", venue: "hyperliquid" },
  { name: "perp-btc-mark-lighter", market: "perp", pair: "btc", priceType: "mark", venue: "lighter" },
  { name: "perp-eth-index", market: "perp", pair: "eth", priceType: "index", venue: "lighter" },
];

describe("market picker", () => {
  it("offers only pairs, price types, and venues with an enabled feed", () => {
    const choice = marketOptions(catalog, { market: "perp", pair: "btc", priceType: "index", venue: "lighter" });
    expect(choice.pairs).toEqual(["btc", "eth"]);
    expect(choice.prices).toEqual(["mark"]);
    expect(choice.venues).toEqual(["hyperliquid", "lighter"]);
    expect(choice.feed?.name).toBe("perp-btc-mark-lighter");
  });

  it("keeps the exact selected feed when it is available", () => {
    const selected = catalog[2]!;
    expect(marketOptions(catalog, selected).feed).toBe(selected);
  });

  it("does not produce a request when the pair is cleared or the catalog is empty", () => {
    expect(marketOptions(catalog, { market: "perp", pair: null }).feed).toBeUndefined();
    expect(marketOptions([], {}).feed).toBeUndefined();
  });
});
