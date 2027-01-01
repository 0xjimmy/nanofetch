import { expect, test } from "bun:test";
import type { TrackedFeed } from "@nanofetch/sdk";
import { decodePricePayload, formatPrice, matchFeed } from "./live-v1";

const feeds: TrackedFeed[] = [
  {
    policyHash: "0x6f66659289e8f57c572afaf7ea8f660b49404c45ecfb2ecf05ea1948260acbf7",
    label: "BTC/USD perpetual mark",
    category: "Crypto",
    source: "mainnet.zklighter.elliot.ai",
    schema: [{ name: "markPrice", type: "uint128" }],
    intervalSeconds: 10,
  },
  {
    policyHash: "0x2a6ba5ef1b6d43dad83d645d79ee8cde12550cf48b80573e9adb8f4a2e55bb56",
    label: "Binance BTC/USDT spot last trade",
    category: "Crypto",
    source: "data-api.binance.vision",
    schema: [{ name: "lastPrice", type: "uint128" }],
    intervalSeconds: 10,
  },
  {
    policyHash: "0x789779d9a3c326942cbe6081836dc0558208bdcc6ad8f4e5a2bb5af7c546cf77",
    label: "Binance XLM/USDT spot last trade",
    category: "Crypto",
    source: "data-api.binance.vision",
    schema: [{ name: "lastPrice", type: "uint128" }],
    intervalSeconds: 3600,
  },
];

test("matchFeed prefers the SYMBOL/USD curated label", () => {
  expect(matchFeed(feeds, "BTC").label).toBe("BTC/USD perpetual mark");
  expect(matchFeed(feeds, "BTCSPOT").label).toBe("Binance BTC/USDT spot last trade");
  expect(matchFeed(feeds, "XLM").label).toBe("Binance XLM/USDT spot last trade");
});

test("decodePricePayload accepts 32-byte curated prices and 64-byte trade times", () => {
  const curated = new Uint8Array(32);
  curated[31] = 100;
  expect(decodePricePayload(curated)).toEqual({ price: 100n, tradeTimeMs: 0n });
  const traded = new Uint8Array(64);
  traded[31] = 100;
  traded[63] = 7;
  expect(decodePricePayload(traded)).toEqual({ price: 100n, tradeTimeMs: 7n });
  expect(formatPrice(400000100n)).toBe("4.00000100");
});
