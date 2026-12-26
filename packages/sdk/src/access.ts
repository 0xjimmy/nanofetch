export interface ApiQuota {
  units: number;
  windowSeconds: number;
}

export interface PaymentPrice {
  asset: "USDC";
  network: "eip155:8453" | "eip155:84532";
  amount: string;
  recipient?: string;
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

function fields(value: unknown, allowed: string[]): Record<string, unknown> {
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
  const { asset, network, amount, recipient, expiresInSeconds } =
    fields(value, ["asset", "network", "amount", "recipient", "expiresInSeconds"]);
  if (asset !== "USDC" || (network !== "eip155:8453" && network !== "eip155:84532") ||
      typeof amount !== "string" || !/^[1-9][0-9]{0,77}$/.test(amount) || BigInt(amount) >= 2n ** 256n) {
    throw new Error("Unsupported payment price.");
  }
  const result: PaymentPrice = { asset, network, amount, expiresInSeconds: positive(expiresInSeconds) };
  if (recipient !== undefined) {
    if (typeof recipient !== "string" || !/^0x(?!0{40}$)[a-fA-F0-9]{40}$/.test(recipient)) {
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
  if ("api" in raw) {
    const quota = fields(raw.api, ["units", "windowSeconds"]);
    methods.api = { units: positive(quota.units), windowSeconds: positive(quota.windowSeconds) };
  }
  for (const method of ["x402", "mpp"] as const) {
    if (!(method in raw)) continue;
    const prices = fields(raw[method], ["observation", "historyPage"]);
    methods[method] = { observation: price(prices.observation), historyPage: price(prices.historyPage) };
  }
  if (!Object.keys(methods).length) throw new Error("Enable at least one access method.");
  return { version: 1, methods };
}

/** Compare parsed terms for one purchase. Bind the request and challenge separately. */
export function authorizationTerms(access: PublicAccess, method: keyof AccessMethods, product: Product): string {
  const terms = method === "api" ? access.methods.api : access.methods[method]?.[product];
  if (!terms) throw new Error("Access method disabled.");
  return JSON.stringify([access.version, method, product, terms]);
}
