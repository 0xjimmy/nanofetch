import { useSignal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { hashPolicy, type Policy } from "@nanofetch/sdk";
import { CodeBlock } from "@/components/ui/code-block";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { schemaText } from "@/layout";
import { chainInput, consumerCode } from "./consumers";

export const methods = [
  ["API key", "Use your API key on the server."],
  ["x402", "Use a wallet to sign the payment request."],
  ["MPP", "Approve the payment challenge with your MPP client."],
] as const;

type Props = { policy: Policy; ageMs: number; payment: string; tracked?: boolean };

export function integrationCode({ policy, ageMs, payment }: Props, trackedHash?: string, http = false) {
  const key = payment === "API key";
  const setup = key ? `const apiKey = process.env.NANOFETCH_API_KEY;
if (!apiKey) throw new Error("Set NANOFETCH_API_KEY");`
    : `// Handle the ${payment} challenge for this gateway only.
import { paidFetch } from "./payments";`;
  const source = trackedHash ? `const policyHash = "${trackedHash}";`
    : `const policy = parsePolicy(${JSON.stringify(policy, null, 2).replaceAll('"__proto__":', '["__proto__"]:')});`;
  const input = `{ ${trackedHash ? "policyHash" : "policy"}, observedAfterMs }`;
  const request = http ? `const response = await ${key ? "fetch" : "paidFetch"}(new URL("/api/observe", baseUrl), {
  method: "POST",
  redirect: "error",
  headers: {
    "Content-Type": "application/json",
    "Idempotency-Key": crypto.randomUUID(),${key ? '\n    "X-API-Key": apiKey,' : ""}
  },
  body: JSON.stringify(${input}),
});
if (!response.ok) throw new Error("Observation request failed");
const result = parseObservation(await response.json());`
    : `const result = await api.observe(${input});`;
  return `import { createNanoFetchClient${trackedHash ? "" : ", parsePolicy"}${http ? ", parseObservation" : ""} } from "@nanofetch/sdk";
${setup}

const baseUrl = process.env.NANOFETCH_URL;
if (!baseUrl) throw new Error("Set NANOFETCH_URL");
const api = createNanoFetchClient({ baseUrl${http ? "" : key ? ", apiKey" : ", requestFetch: paidFetch"} });
${source}
const observedAfterMs = Date.now() - ${ageMs};
${request}
const session = await api.getSession(result.keyHash);
export { result, session, observedAfterMs };`;
}

export function Integration(props: Props) {
  const digest = useSignal<string | null>(null);
  const { policy, ageMs, payment } = props;
  useEffect(() => {
    let active = true;
    hashPolicy(policy).then(hash => { if (active) digest.value = hash; },
      () => { if (active) digest.value = ""; });
    return () => { active = false; };
  }, [policy]);

  const hash = digest.value;
  if (!hash) return <p role="status">{hash === null ? "Preparing examples…" : "Could not compute the policy hash."}</p>;
  const trackedHash = props.tracked ? hash : undefined;
  const examples = consumerCode(hash, ageMs);
  return <div class="min-w-0 space-y-8">
    <section class="min-w-0 space-y-3">
      <h2 class="text-xl">1. Fetch off-chain</h2>
      <p class="muted">Set NANOFETCH_URL to your gateway. {payment === "API key"
        ? "Keep NANOFETCH_API_KEY on the server."
        : `Supply a ${payment} client in ./payments. Reuse the request body and Idempotency-Key on retry.`}</p>
      <Tabs defaultValue="sdk">
        <TabsList aria-label="Fetch method">
          <TabsTrigger value="sdk">TypeScript SDK</TabsTrigger>
          <TabsTrigger value="http">HTTP fetch</TabsTrigger>
        </TabsList>
        {["sdk", "http"].map(method => <TabsContent key={method} value={method} class="space-y-2">
          <CodeBlock label="observe.ts" language="ts" code={integrationCode(props, trackedHash, method === "http")}
            size="sm" wrap collapsible collapsedHeight={224} expandedHeight={560} />
          <p class="muted">{method === "sdk" ? "The SDK verifies the receipt before returning it."
            : "HTTP fetch only parses the response. Verify the receipt before using the payload."}</p>
        </TabsContent>)}
      </Tabs>
    </section>
    <section class="min-w-0 space-y-3">
      <h2 class="text-xl">2. Verify and consume</h2>
      <p class="muted">Expected output · <code class="break-all">{schemaText(policy.program.outputs)}</code></p>
      <Tabs defaultValue="ts">
        <TabsList aria-label="Consumer platform" class="w-full sm:w-fit [&_button]:px-1.5 [&_button]:text-xs sm:[&_button]:text-sm">
          <TabsTrigger value="ts">TypeScript</TabsTrigger>
          <TabsTrigger value="evm">Solidity · EVM</TabsTrigger>
          <TabsTrigger value="svm">Rust · SVM</TabsTrigger>
        </TabsList>
        <TabsContent value="ts" class="space-y-3">
          <p class="muted">Use this check on a server or in a browser. Pass the receipt and session from step 1. Keep the original cutoff in the consumer.</p>
          <CodeBlock label="verify.ts" language="ts" code={examples.ts} size="sm" wrap />
          <p class="muted">The current SDK only supports simulated receipts. This example rejects them.</p>
        </TabsContent>
        {(["evm", "svm"] as const).map(target => <TabsContent key={target} value={target} class="space-y-3">
          <p class="muted">V1 template · The chain verifier is pending. Pin the deployment and registry.
            Register the session proof once on this chain. Submit the receipt, ABI payload and session public key for each observation.</p>
          <CodeBlock label="pack.ts" language="ts" code={chainInput} size="sm" wrap collapsible collapsedHeight={108} expandedHeight={540} />
          <CodeBlock label={target === "evm" ? "Consumer.sol" : "consumer.rs"} language={target === "evm" ? "solidity" : "rust"}
            code={examples[target]} size="sm" wrap />
          <p class="muted">{target === "evm" ? "Bind the verifier to the trusted registry. Use block time in milliseconds."
            : "Check the session account address and owner. Use the Solana clock and persist the replay check in a program-owned account."}</p>
        </TabsContent>)}
      </Tabs>
    </section>
  </div>;
}
