import { isAddress } from "viem";

import { VARIANT_CONFIG } from "../config/variant.generated.ts";
import { createPaymentGate, DEFAULT_FACILITATOR_URL, resolvePaymentNetwork } from "../payments/index.ts";
import type { PaymentGate } from "../payments/index.ts";
import type { ServiceStore } from "../store/interface.ts";
import type { GatewayRuntimeSettings, PaymentNetworkPreset, PaymentNetworkSpec } from "../types.ts";

export interface RuntimeDefaultsInput {
  priceZkUsd?: string;
  recipient?: string;
  realm?: string;
  facilitatorUrl?: string;
  rpcUrl?: string;
  paymentNetwork?: PaymentNetworkSpec;
  demoKeyEnabled?: boolean;
  allowInlinePolicies?: boolean;
  apiKeyEnabled?: boolean;
  x402Enabled?: boolean;
  mppEnabled?: boolean;
  x402PriceUsd?: string;
  mppPriceUsd?: string;
}

export const DEFAULT_PUBLIC_DEMO_KEY = "nf_demo_public_key";

const PRICE_RE = /^\d+(?:\.\d{1,6})?$/;

export function buildDefaultRuntimeSettings(input: RuntimeDefaultsInput = {}): GatewayRuntimeSettings {
  const baseNet = input.paymentNetwork ?? resolvePaymentNetwork(
    VARIANT_CONFIG.defaults.payments.preset as PaymentNetworkPreset,
  );
  const fallbackPrice = input.priceZkUsd ?? VARIANT_CONFIG.defaults.auth.x402.priceUsd;
  return {
    allowInlinePolicies: input.allowInlinePolicies ?? VARIANT_CONFIG.defaults.allowInlinePolicies,
    demoKeyEnabled: input.demoKeyEnabled ?? VARIANT_CONFIG.defaults.demoKeyEnabled,
    auth: {
      apiKey: { enabled: input.apiKeyEnabled ?? VARIANT_CONFIG.defaults.auth.apiKey.enabled },
      x402: {
        enabled: input.x402Enabled ?? VARIANT_CONFIG.defaults.auth.x402.enabled,
        priceUsd: input.x402PriceUsd ?? fallbackPrice,
      },
      mpp: {
        enabled: input.mppEnabled ?? VARIANT_CONFIG.defaults.auth.mpp.enabled,
        priceUsd: input.mppPriceUsd ?? fallbackPrice,
      },
    },
    payments: {
      network: baseNet,
      recipient: input.recipient ?? VARIANT_CONFIG.defaults.payments.recipient,
      realm: input.realm ?? VARIANT_CONFIG.defaults.payments.realm,
      facilitatorUrl: input.facilitatorUrl ?? VARIANT_CONFIG.defaults.payments.facilitatorUrl ?? DEFAULT_FACILITATOR_URL,
      rpcUrl: input.rpcUrl ?? VARIANT_CONFIG.defaults.payments.rpcUrl,
    },
    updatedAtMs: 0,
  };
}

export function validateRuntimeSettingsPatch(
  current: GatewayRuntimeSettings,
  patch: unknown,
): GatewayRuntimeSettings {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("Settings update must be a JSON object.");
  }
  const body = patch as Record<string, unknown>;
  const next: GatewayRuntimeSettings = structuredClone(current);

  if (body["allowInlinePolicies"] !== undefined) {
    if (typeof body["allowInlinePolicies"] !== "boolean") throw new Error("allowInlinePolicies must be a boolean.");
    next.allowInlinePolicies = body["allowInlinePolicies"];
  }
  if (body["demoKeyEnabled"] !== undefined) {
    if (typeof body["demoKeyEnabled"] !== "boolean") throw new Error("demoKeyEnabled must be a boolean.");
    next.demoKeyEnabled = body["demoKeyEnabled"];
  }

  if (body["auth"] !== undefined) {
    if (!body["auth"] || typeof body["auth"] !== "object" || Array.isArray(body["auth"])) {
      throw new Error("auth must be an object.");
    }
    const auth = body["auth"] as Record<string, unknown>;
    if (auth["apiKey"] && typeof auth["apiKey"] === "object") {
      const apiKey = auth["apiKey"] as Record<string, unknown>;
      if (apiKey["enabled"] !== undefined) {
        if (typeof apiKey["enabled"] !== "boolean") throw new Error("auth.apiKey.enabled must be a boolean.");
        next.auth.apiKey.enabled = apiKey["enabled"];
      }
    }
    for (const proto of ["x402", "mpp"] as const) {
      if (auth[proto] && typeof auth[proto] === "object") {
        const cfg = auth[proto] as Record<string, unknown>;
        if (cfg["enabled"] !== undefined) {
          if (typeof cfg["enabled"] !== "boolean") throw new Error(`auth.${proto}.enabled must be a boolean.`);
          next.auth[proto].enabled = cfg["enabled"];
        }
        if (cfg["priceUsd"] !== undefined) {
          if (typeof cfg["priceUsd"] !== "string" || !PRICE_RE.test(cfg["priceUsd"].trim()) || Number(cfg["priceUsd"]) <= 0) {
            throw new Error(`auth.${proto}.priceUsd must be a positive decimal USD amount.`);
          }
          next.auth[proto].priceUsd = cfg["priceUsd"].trim();
        }
      }
    }
  }

  if (body["payments"] !== undefined) {
    if (!body["payments"] || typeof body["payments"] !== "object" || Array.isArray(body["payments"])) {
      throw new Error("payments must be an object.");
    }
    const pay = body["payments"] as Record<string, unknown>;
    if (pay["recipient"] !== undefined) {
      if (typeof pay["recipient"] !== "string") throw new Error("payments.recipient must be a string.");
      const trimmed = pay["recipient"].trim();
      if (trimmed && !isAddress(trimmed)) throw new Error("payments.recipient must be a valid EVM address or empty.");
      next.payments.recipient = trimmed;
    }
    if (pay["realm"] !== undefined) {
      if (typeof pay["realm"] !== "string" || !pay["realm"].trim()) throw new Error("payments.realm must be non-empty.");
      next.payments.realm = pay["realm"].trim();
    }
    if (pay["facilitatorUrl"] !== undefined) {
      if (typeof pay["facilitatorUrl"] !== "string" || !pay["facilitatorUrl"].trim().startsWith("https://")) {
        throw new Error("payments.facilitatorUrl must be an HTTPS URL.");
      }
      next.payments.facilitatorUrl = pay["facilitatorUrl"].trim();
    }
    if (pay["rpcUrl"] !== undefined) {
      if (typeof pay["rpcUrl"] !== "string") throw new Error("payments.rpcUrl must be a string.");
      const trimmed = pay["rpcUrl"].trim();
      if (trimmed && !/^https?:\/\//.test(trimmed)) throw new Error("payments.rpcUrl must be an HTTP(S) URL or empty.");
      next.payments.rpcUrl = trimmed;
    }
    if (pay["network"] !== undefined && typeof pay["network"] === "object" && pay["network"] !== null) {
      const net = pay["network"] as Record<string, unknown>;
      const preset = net["preset"] as PaymentNetworkPreset | undefined;
      if (preset === "base-sepolia-usdc" || preset === "base-mainnet-usdc") {
        next.payments.network = resolvePaymentNetwork(preset);
      } else if (preset === "custom") {
        next.payments.network = resolvePaymentNetwork("custom", {
          chainId: Number(net["chainId"]),
          name: String(net["name"] ?? ""),
          symbol: String(net["symbol"] ?? ""),
          address: String(net["address"] ?? "") as `0x${string}`,
          decimals: Number(net["decimals"]),
          eip712Name: String(net["eip712Name"] ?? ""),
          eip712Version: String(net["eip712Version"] ?? ""),
        });
      } else {
        throw new Error("payments.network.preset must be base-sepolia-usdc, base-mainnet-usdc, or custom.");
      }
    }
  }

  next.updatedAtMs = Date.now();
  return next;
}

export async function resolveActiveRuntime(options: {
  store: ServiceStore;
  defaults: GatewayRuntimeSettings;
  staticPaymentGate?: PaymentGate;
  mppSecretKey?: string;
}): Promise<{ settings: GatewayRuntimeSettings; paymentGate?: PaymentGate }> {
  const stored = await options.store.getGatewaySettings();
  const settings = stored ?? options.defaults;

  // If no dynamic override was saved and a static paymentGate was explicitly injected (e.g. unit tests), use it.
  if (!stored && options.staticPaymentGate) {
    return { settings, paymentGate: options.staticPaymentGate };
  }

  const anyMachinePayment = settings.auth.x402.enabled || settings.auth.mpp.enabled;
  if (!anyMachinePayment) {
    return { settings };
  }
  const recipient = settings.payments.recipient.trim();
  const secretKey = options.mppSecretKey?.trim();
  if (!secretKey || !recipient || !isAddress(recipient)) {
    return { settings, ...(options.staticPaymentGate && !stored ? { paymentGate: options.staticPaymentGate } : {}) };
  }

  const paymentGate = createPaymentGate({
    recipient,
    secretKey,
    realm: settings.payments.realm || VARIANT_CONFIG.variant.id,
    network: settings.payments.network,
    protocols: {
      x402: settings.auth.x402.enabled,
      mpp: settings.auth.mpp.enabled,
    },
    facilitatorUrl: settings.payments.facilitatorUrl || DEFAULT_FACILITATOR_URL,
    ...(settings.payments.rpcUrl ? { rpcUrl: settings.payments.rpcUrl } : {}),
  });
  return { settings, paymentGate };
}
