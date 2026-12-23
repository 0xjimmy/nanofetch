import policy from "../../../../../docs/examples/policy.json";
import observation from "../../../../../docs/examples/observation.json";
import registration from "../../../../../docs/examples/registration.json";
import { hashPolicy, type PolicyV1, type TrackedFeed } from "../sdk/index.ts";
import { mockDeploymentId, mockKeyHash, mockPublicKey, mockSignature } from "../sdk/mock.ts";

export { observation as exampleObservation, registration as exampleRegistration };
export const examplePolicy: PolicyV1 = {
  ...policy,
  version: 1,
  transport: { ...policy.transport, method: "GET" },
  program: {
    ...policy.program,
    dslVersion: 1,
    outputs: policy.program.outputs.map(output => ({
      ...output, solType: output.name === "price" ? "uint128" : "uint64",
    })),
  },
};

export const mockSession = {
  keyHash: mockKeyHash, deploymentId: mockDeploymentId, publicKey: mockPublicKey,
  issuedAtMs: 1, expiresAtMs: Number.MAX_SAFE_INTEGER, mock: true,
} as const;

const seeds = [
  ["BTC", "BTC/USD", "Crypto", 97_512.24, 10],
  ["ETH", "ETH/USD", "Crypto", 3_624.50, 10],
  ["SOL", "SOL/USD", "Crypto", 174.13, 10],
  ["EUR", "EUR/USD", "FX", 1.0842, 30],
  ["AAPL", "AAPL/USD", "Stocks", 213.58, 60],
  ["XAU", "XAU/USD", "Commodities", 2_656.11, 60],
  ["NYC", "NYC Temp", "Weather", 21.5, 300],
  ["GITHUB", "GitHub Stars", "Other", 12_458, 600],
] as const;

export function seededFeeds() {
  return Promise.all(seeds.map(async ([symbol, label, category, price, intervalSeconds]) => {
    const url = examplePolicy.transport.url.replace("asset=BTC", "asset=" + symbol);
    const policy = { ...examplePolicy, transport: { ...examplePolicy.transport, url } };
    const feed: TrackedFeed = {
      policyHash: await hashPolicy(policy), label, category, source: new URL(url).hostname,
      schema: policy.program.outputs.map(({ name, solType }) => ({ name, solType })),
      intervalSeconds,
    };
    return { feed, policy, price };
  }));
}

export function mockObservation(policyHash: string, observedAtMs: number, price: number) {
  const word = (value: number) => value.toString(16).padStart(64, "0");
  const startedAtMs = observedAtMs - 300;
  const payload = "0x" + word(Math.round(price * 1e8)) + word(observedAtMs - 400);
  const result = { payload, observedAtMs, startedAtMs, keyHash: mockSession.keyHash };
  return { ...result, signature: mockSignature(policyHash, result) };
}
