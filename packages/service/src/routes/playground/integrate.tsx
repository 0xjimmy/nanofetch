import { usePolicyHash } from "./preview";
import type { Hash, Policy } from "@nanofetch/sdk";
import { CodeBlock } from "@/components/ui/code-block";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { schemaText } from "@/layout";
import type { Selection } from "./access";
import { chainInput, consumerCode } from "./consumers";

type Props = { policy: Policy; ageMs: number; payment: string; tracked?: boolean };

export function integrationCode({ policy, ageMs, payment }: Props, trackedHash?: Hash, http = false) {
  const key = payment === "API key";
  const mpp = payment === "MPP";
  const parser = mpp ? "parseMppChallenge" : "parseX402Challenge";
  const imports = ["createNanoFetchClient"];
  if (!trackedHash) imports.push("parsePolicy");
  if (http) imports.push("parseObservation", "readApiResponse");
  if (!key) imports.push(parser, "type PaymentAdapter");

  const setup = key ? `const apiKey = process.env.NANOFETCH_API_KEY;
if (!apiKey) throw new Error("Set NANOFETCH_API_KEY");`
    : `const payment: PaymentAdapter = {
  method: "${mpp ? "mpp" : "x402"}",
  authorize(request) {
    ${parser}(request.challenge);
    // Check the origin, request, price, recipient and expiry before signing.
    // Return the wallet credential${mpp ? " without the Payment prefix" : ""}.
    throw new Error("Connect your wallet to authorize the offer");
  },
};`;
  const source = trackedHash ? `const policyHash = "${trackedHash}";`
    : `const policy = parsePolicy(${JSON.stringify(policy, null, 2).replaceAll('"__proto__":', '["__proto__"]:')});`;
  const input = `{ ${trackedHash ? "policyHash" : "policy"}, observedAfterMs }`;
  const challenge = key ? "" : `
if (response.status === 402) {
  const challenge = response.headers.get("${mpp ? "WWW-Authenticate" : "Payment-Required"}");
  if (!challenge) throw new Error("Missing ${payment} challenge");
  await response.body?.cancel();
  const credential = await payment.authorize({
    url, product: "observation", idempotencyKey, body, challenge,
  });
  headers.set("${mpp ? "Authorization" : "Payment-Signature"}", ${mpp ? '"Payment " + ' : ""}credential);
  response = await submit();
}`;
  const request = http ? `const url = new URL("/api/observe", baseUrl).href;
const idempotencyKey = crypto.randomUUID();
const body = JSON.stringify(${input});
const headers = new Headers({
  "Content-Type": "application/json",
  "Idempotency-Key": idempotencyKey,${key ? '\n  "X-API-Key": apiKey,' : ""}
});
const submit = () => fetch(url, {
  method: "POST", redirect: "error", credentials: "omit", headers, body,
});
${key ? "const" : "let"} response = await submit();${challenge}
const result = parseObservation(await readApiResponse(response));`
    : `const result = await api.observe(${input});`;
  return `import { ${imports.join(", ")} } from "@nanofetch/sdk";

const baseUrl = process.env.NANOFETCH_URL;
if (!baseUrl) throw new Error("Set NANOFETCH_URL");
${setup}
const api = createNanoFetchClient({ baseUrl${http ? "" : key ? ", apiKey" : ", payment"} });
${source}
const observedAfterMs = Date.now() - ${ageMs};
${request}
const session = await api.getSession(result.keyHash);
export { result, session, observedAfterMs };`;
}

export function Integration(props: Props & Selection) {
  const { policy, ageMs, payment } = props;
  const hash = usePolicyHash(policy);
  if (!hash) return <p role="status">{hash === undefined ? "Preparing examples…" : "Could not compute the policy hash."}</p>;
  const trackedHash = props.tracked ? hash : undefined;
  const examples = consumerCode(hash, ageMs);
  return <div class="min-w-0 space-y-8">
    <section class="min-w-0 space-y-3">
      <h2 class="text-xl">1. Fetch off-chain</h2>
      <p class="muted">Set NANOFETCH_URL to your gateway. {payment === "API key"
        ? "Keep NANOFETCH_API_KEY on the server."
        : `Connect your ${payment} wallet in authorize. Keep the request body and Idempotency-Key for retries.`}</p>
      <p class="muted">BLS signature and Groth16 proof verification are pending. The SDK rejects signed results. A payment can still settle.</p>
      <Tabs defaultValue="sdk">
        <TabsList aria-label="Fetch method">
          <TabsTrigger value="sdk">TypeScript SDK</TabsTrigger>
          <TabsTrigger value="http">HTTP fetch</TabsTrigger>
        </TabsList>
        {["sdk", "http"].map(method => <TabsContent key={method} value={method} class="space-y-2">
          <CodeBlock label="observe.ts" language="ts" code={integrationCode(props, trackedHash, method === "http")}
            size="sm" wrap collapsible collapsedHeight={224} expandedHeight={560} />
          {method === "http" && <p class="muted">HTTP fetch only parses the response. Verify the receipt before you use the payload.</p>}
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
          <p class="muted">Use the expected policy and the original cutoff when you check the receipt.</p>
          <CodeBlock label="verify.ts" language="ts" code={examples.ts} size="sm" wrap />
        </TabsContent>
        {(["evm", "svm"] as const).map(target => <TabsContent key={target} value={target} class="space-y-3">
          <p class="muted">Placeholder only · The chain verifier is pending. Pin the deployment and registry.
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
