import { catalog } from "./catalog";
import { decodePayload, type TrackedFeed } from "@nanofetch/sdk";

export const byLabel = new Map(catalog.map(entry => [entry.label, entry]));

export function feedUnit(label: string) {
  return byLabel.get(label)?.unit ?? "USD";
}

export function formatValue(label: string, value: number) {
  const unit = feedUnit(label);
  const price = ["USD", "USDT", "JPY"].includes(unit);
  const text = value.toLocaleString("en-US", {
    minimumFractionDigits: price ? 2 : 0, maximumFractionDigits: price ? 8 : 1,
  });
  return unit === "USD" ? "$" + text : text + " " + unit;
}

// Curated V1 policies return one integer. Keep the original ABI word for inspection.
export function feedScale(category: TrackedFeed["category"]) {
  return category === "Weather" ? 10 : category === "Other" ? 1 : 1e8;
}

export function reading(payload: string, feed?: TrackedFeed) {
  if (feed?.schema.length === 1 && /^0x[0-9a-f]{64}$/.test(payload)) {
    const field = feed.schema[0]!;
    const raw = BigInt(payload);
    const integer = field.solType === "int32" ? BigInt.asIntN(256, raw) : raw;
    return { value: Number(integer) / feedScale(feed.category), decoded: { [field.name]: String(integer) } };
  }
  const { price, tradeTimeMs } = decodePayload(payload);
  return { value: Number(price) / 1e8, decoded: { price: String(price), tradeTimeMs } };
}
