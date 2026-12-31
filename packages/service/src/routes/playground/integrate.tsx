import { usePolicyHash } from "./preview";
import type { Hash, Policy } from "@nanofetch/sdk";
import { CodeBlock } from "@/components/ui/code-block";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { chainInput, consumerCode } from "./consumers";
import { Verify } from "./verify";

type Props = { policy: Policy; ageMs: number; payment: string; tracked?: boolean };

export function integrationCode({ policy, ageMs, payment }: Props, trackedHash?: Hash, http = false) {
  const key = payment === "API key";
  const mpp = payment === "MPP";
  const parser = mpp ? "parseMppChallenge" : "parseX402Challenge";
  const imports = ["BLS", "GNARK", "HYBRID", "createNanoFetchClient", "createVerifierTrust"];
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

import { manifest, pins } from "./trusted-release";
const trust = createVerifierTrust(manifest, pins, { proofScheme: GNARK });
const verification = { sigSuite: trust.manifest.session.keyBinding === "keyset-v1" ? HYBRID : BLS, proofScheme: GNARK } as const;
const baseUrl = process.env.NANOFETCH_URL;
if (!baseUrl) throw new Error("Set NANOFETCH_URL");
${setup}
const api = createNanoFetchClient({ baseUrl, trust, verification${http ? "" : key ? ", apiKey" : ", payment"} });
${source}
const observedAfterMs = Date.now() - ${ageMs};
${request}
const session = await trust.resolveSession(result.keyHash, api.getSession);
export { result, session, observedAfterMs };`;
}

function paymentHeader(payment: string) {
  if (payment === "API key") return { name: "X-API-Key", prefix: "" };
  if (payment === "MPP") return { name: "Authorization", prefix: "Payment " };
  return { name: "Payment-Signature", prefix: "" };
}

function curlCode({ policy, ageMs, payment }: Props, policyHash?: Hash) {
  const { name, prefix } = paymentHeader(payment);
  const auth = payment === "API key" ? 'credential="${NANOFETCH_API_KEY:?Set NANOFETCH_API_KEY}"'
    : `status=$(curl -sS -D /dev/stderr -o /dev/null -w '%{http_code}' "\${request[@]}")
[[ "$status" == 402 ]] || exit 1
# Check the challenge and authorize it with your wallet.
read -rs -p "Wallet credential${prefix ? " without the Payment prefix" : ""}: " credential`;
  return `#!/usr/bin/env bash
set -euo pipefail
idempotencyKey=$(uuidgen)
body=$(jq -c '.observedAfterMs = ((now * 1000 | floor) - ${ageMs})' <<'JSON'
${JSON.stringify(policyHash ? { policyHash } : { policy }, null, 2)}
JSON
)
request=("$NANOFETCH_URL/api/observe"
  -H "Content-Type: application/json"
  -H "Idempotency-Key: $idempotencyKey"
  --data-binary "$body")
${auth}
result=$(curl -fsS "\${request[@]}" -H "${name}: ${prefix}$credential")
keyHash=$(jq -er '.keyHash | select(test("^0x[0-9a-f]{64}$"))' <<< "$result")
session=$(curl -fsS "$NANOFETCH_URL/api/sessions/$keyHash")
printf '%s\\n' "$result" "$session"`;
}

function goCode(payment: string) {
  const { name, prefix } = paymentHeader(payment);
  return `package client

import (
    "bytes"
    "encoding/json"
    "fmt"
    "net/http"
    "regexp"
)

// Pass the same JSON body and key on each retry.
func Observe(baseURL, key, credential string, body []byte) (json.RawMessage, json.RawMessage, error) {
    client := &http.Client{
        CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
    }
    req, err := http.NewRequest("POST", baseURL+"/api/observe", bytes.NewReader(body))
    if err != nil { return nil, nil, err }
    req.Header.Set("Content-Type", "application/json")
    req.Header.Set("Idempotency-Key", key)
    req.Header.Set("${name}", ${prefix ? '"Payment " + ' : ""}credential)

    res, err := client.Do(req)
    if err != nil { return nil, nil, err }
    defer res.Body.Close()
    if res.StatusCode != 200 { return nil, nil, fmt.Errorf("observe: %s", res.Status) }
    var result, session json.RawMessage
    if err := json.NewDecoder(res.Body).Decode(&result); err != nil { return nil, nil, err }
    var ref struct{ KeyHash string }
    if err := json.Unmarshal(result, &ref); err != nil { return nil, nil, err }
    if ok, _ := regexp.MatchString("^0x[0-9a-f]{64}$", ref.KeyHash); !ok {
        return nil, nil, fmt.Errorf("invalid keyHash")
    }

    proof, err := client.Get(baseURL + "/api/sessions/" + ref.KeyHash)
    if err != nil { return nil, nil, err }
    defer proof.Body.Close()
    if proof.StatusCode != 200 { return nil, nil, fmt.Errorf("session: %s", proof.Status) }
    if err := json.NewDecoder(proof.Body).Decode(&session); err != nil { return nil, nil, err }
    return result, session, nil
}`;
}

function rustCode(payment: string) {
  const { name, prefix } = paymentHeader(payment);
  return `use reqwest::{redirect::Policy, Client};
use serde_json::Value;

// Pass the same JSON body and key on each retry.
async fn observe(base_url: &str, key: &str, credential: &str, body: &Value)
    -> Result<(Value, Value), Box<dyn std::error::Error>>
{
    let client = Client::builder().redirect(Policy::none()).build()?;
    let result: Value = client.post(format!("{base_url}/api/observe"))
        .header("Idempotency-Key", key)
        .header("${name}", ${prefix ? 'format!("Payment {credential}")' : "credential"})
        .json(body).send().await?.error_for_status()?.json().await?;
    let key_hash = result["keyHash"].as_str().ok_or("Missing keyHash")?;
    let hex = key_hash.strip_prefix("0x").ok_or("Invalid keyHash")?;
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid keyHash".into());
    }
    let session = client.get(format!("{base_url}/api/sessions/{key_hash}"))
        .send().await?.error_for_status()?.json().await?;
    Ok((result, session))
}`;
}

const fetchTargets = [
  { id: "sdk", label: "TypeScript SDK", file: "observe.ts", language: "ts" },
  { id: "http", label: "HTTP fetch", file: "observe.ts", language: "ts" },
  { id: "curl", label: "cURL", file: "observe.sh", language: "bash" },
  { id: "go", label: "Go", file: "observe.go", language: "go" },
  { id: "rust", label: "Rust", file: "observe.rs", language: "rust" },
] as const;

const verifyTargets = [
  { id: "ts", label: "TypeScript", file: "verify.ts", language: "ts" },
  { id: "evm", label: "Solidity · EVM", file: "Consumer.sol", language: "solidity" },
  { id: "svm", label: "Rust · SVM", file: "consumer.rs", language: "rust" },
  { id: "go", label: "Go · Off-chain", file: "consumer.go", language: "go" },
] as const;

const tabStyle = "h-auto max-w-full flex-wrap [&_button]:h-10";

export function Integration(props: Props & { verifierUrl: string }) {
  const { policy, ageMs, payment } = props;
  const hash = usePolicyHash(policy);
  if (!hash) return <p role="status">{hash === undefined ? "Preparing examples…" : "Could not compute the policy hash."}</p>;
  const trackedHash = props.tracked ? hash : undefined;
  const examples = consumerCode(hash, ageMs, policy.program.outputs);
  const requests = {
    sdk: integrationCode(props, trackedHash),
    http: integrationCode(props, trackedHash, true),
    curl: curlCode(props, trackedHash),
    go: goCode(payment),
    rust: rustCode(payment),
  };
  const instructions = {
    sdk: "Supply independently authenticated manifest pins in trusted-release.ts. A payment can settle before verification fails.",
    http: "Verify the receipt before you use the payload. This example only parses the response.",
    curl: "Run with Bash, jq and uuidgen. Verify the receipt before you use the payload.",
    go: `Pass JSON with ${trackedHash ? "policyHash" : "policy"} and observedAfterMs. Use the request from the cURL example.`,
    rust: `Enable the reqwest json feature. Pass ${trackedHash ? "policyHash" : "policy"} and observedAfterMs as in the cURL example.`,
  };
  return <div class="min-w-0 space-y-8">
    <section class="min-w-0 space-y-3">
      <h2 class="text-xl">1. Fetch off-chain</h2>
      <p class="muted">Set <code>NANOFETCH_URL</code> to your gateway. {payment === "API key"
        ? <>Keep <code>NANOFETCH_API_KEY</code> on the server.</>
        : `Use your ${payment} wallet to authorize the payment. Reuse the request body and Idempotency-Key on retries.`}</p>
      <Tabs defaultValue="sdk">
        <TabsList aria-label="Fetch method" class={tabStyle}>
          {fetchTargets.map(({ id, label }) => <TabsTrigger key={id} value={id}>{label}</TabsTrigger>)}
        </TabsList>
        {fetchTargets.map(({ id, file, language }) => <TabsContent key={id} value={id} class="space-y-3">
          <div class="flex flex-wrap items-center gap-2">
            {id === "go" || id === "rust" ? <Badge variant="outline">HTTP fetch</Badge> : <Badge variant="secondary">Ready</Badge>}
            <p class="muted min-w-48 flex-1">{instructions[id]}</p>
          </div>
          <CodeBlock label={file} language={language} code={requests[id]} size="sm" wrap
            collapsible collapsedHeight={224} expandedHeight={560} />
        </TabsContent>)}
      </Tabs>
    </section>
    <section class="min-w-0 space-y-3 border-t pt-6">
      <h2 class="text-xl">2. Verify and consume</h2>
      <Verify policy={policy} ageMs={ageMs} verifierUrl={props.verifierUrl} />
      <p class="muted">After verification, decode the payload with the policy’s ABI.</p>
      <code class="block wrap-anywhere text-sm">{examples.decode}</code>
      <Tabs defaultValue="ts">
        <TabsList aria-label="Consumer platform" class={tabStyle}>
          {verifyTargets.map(({ id, label }) => <TabsTrigger key={id} value={id}>{label}</TabsTrigger>)}
        </TabsList>
        {verifyTargets.map(({ id, file, language }) => <TabsContent key={id} value={id} class="space-y-3">
          <div class="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{id === "ts" ? "SDK verifier" : "Consumer template"}</Badge>
            <p class="muted min-w-48 flex-1">{id === "evm" || id === "svm"
              ? "Pin the deployment and registry. Register the session proof once on this chain."
              : "Check the receipt against the expected policy and the original cutoff."}</p>
          </div>
          {(id === "evm" || id === "svm") && <CodeBlock label="pack.ts" language="ts" code={chainInput}
            size="sm" wrap collapsible collapsedHeight={108} expandedHeight={540} />}
          <CodeBlock label={file} language={language} code={examples[id]} size="sm" wrap />
          {id === "evm" && <p class="muted">Use the trusted registry and block time in milliseconds.</p>}
          {id === "svm" && <p class="muted">Check the session account address and owner. Use the Solana clock.
            Store the last observation time in a program account to prevent replay.</p>}
        </TabsContent>)}
      </Tabs>
    </section>
  </div>;
}
