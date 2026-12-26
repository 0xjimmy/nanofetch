import { isAddress, zeroAddress, type Address } from "viem";

export interface ApiQuota {
  units: number;
  windowSeconds: number;
}

export interface PaymentPrice {
  asset: string;
  network: `eip155:${number}`;
  amount: string;
  recipient?: Address;
  expiresInSeconds: number;
}

export type Product = "observation" | "historyPage";
export type Prices = Record<Product, PaymentPrice>;

export interface AccessMethods {
  api?: ApiQuota;
  x402?: Prices;
  mpp?: Prices;
}

export interface PublicAccess {
  version: 1;
  methods: AccessMethods;
}

const MAX_UINT256 = (1n << 256n) - 1n;

function fields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) {
    throw new Error("Invalid access fields.");
  }
  return value as Record<string, unknown>;
}

function positive(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error("Expected a positive access limit.");
  }
  return value;
}

function price(value: unknown): PaymentPrice {
  const raw = fields(value, ["asset", "network", "amount", "recipient", "expiresInSeconds"]);
  const { asset, network, amount, recipient, expiresInSeconds } = raw;
  if (typeof asset !== "string" || !/^[A-Za-z0-9._-]{1,32}$/.test(asset) ||
      typeof network !== "string" || !/^eip155:[1-9][0-9]*$/.test(network) ||
      typeof amount !== "string" || !/^[1-9][0-9]{0,77}$/.test(amount) || BigInt(amount) > MAX_UINT256) {
    throw new Error("Unsupported payment price.");
  }
  const result: PaymentPrice = {
    asset, network: network as PaymentPrice["network"], amount, expiresInSeconds: positive(expiresInSeconds),
  };
  if (Object.hasOwn(raw, "recipient")) {
    if (typeof recipient !== "string" || !isAddress(recipient, { strict: false }) || recipient === zeroAddress) {
      throw new Error("Invalid payment recipient.");
    }
    result.recipient = recipient;
  }
  return result;
}

/** Validate untrusted JSON and copy only public fields in a fixed order. */
export function parseAccess(value: unknown): PublicAccess {
  const input = fields(value, ["version", "methods"]);
  if (input.version !== 1) throw new Error("Unsupported access version.");
  const raw = fields(input.methods, ["api", "x402", "mpp"]);
  const methods: AccessMethods = {};
  if (Object.hasOwn(raw, "api")) {
    const quota = fields(raw.api, ["units", "windowSeconds"]);
    methods.api = { units: positive(quota.units), windowSeconds: positive(quota.windowSeconds) };
  }
  for (const method of ["x402", "mpp"] as const) {
    if (!Object.hasOwn(raw, method)) continue;
    const prices = fields(raw[method], ["observation", "historyPage"]);
    methods[method] = { observation: price(prices.observation), historyPage: price(prices.historyPage) };
  }
  if (!Object.keys(methods).length) throw new Error("Enable at least one access method.");
  return { version: 1, methods };
}

/** Compare parsed terms for one purchase. Bind the request and challenge separately. */
export function authorizationTerms(access: PublicAccess, method: keyof AccessMethods, product: Product): string {
  if (product !== "observation" && product !== "historyPage") throw new Error("Unsupported access product.");
  if (method === "api") {
    const quota = access.methods.api;
    if (!quota) throw new Error("Access method disabled.");
    return JSON.stringify([access.version, method, product, { units: quota.units, windowSeconds: quota.windowSeconds }]);
  }
  if (method !== "x402" && method !== "mpp") throw new Error("Access method disabled.");
  const selected = access.methods[method]?.[product];
  if (!selected) throw new Error("Access method disabled.");
  const { asset, network, amount, recipient, expiresInSeconds } = selected;
  return JSON.stringify([access.version, method, product, {
    asset, network, amount, expiresInSeconds, ...(recipient !== undefined ? { recipient } : {}),
  }]);
}
