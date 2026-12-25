import { CodeBlock } from "@/components/ui/code-block";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { Policy } from "@nanofetch/sdk";

type Source = { kind: "tracked"; hash: string } | { kind: "mock"; policy: Policy } | { kind: "sample"; policy: Policy };

function browserExamples(source: Source, age: string, payment: string) {
  if (source.kind === "sample" || (source.kind === "mock" && payment === "Public preview")) return {
    request: `// Local draft. No public feed is registered for this policy.
const policy = ${JSON.stringify(source.policy, null, 2)};`,
    verify: `// No signed observation is available. Inspect the output schema.
console.table(policy.program.outputs);`,
  };
  if (payment === "Public preview" && source.kind === "tracked") return {
    request: `const response = await fetch("/api/feeds/${source.hash}/latest");
if (!response.ok) throw new Error("Feed unavailable");
const feed = await response.json();`,
    verify: `// Public values have no signature. Check age only.
if (!Number.isSafeInteger(feed.observedAtMs) ||
    feed.observedAtMs <= Date.now() - ${age} * 1000) {
  throw new Error("Invalid or stale observation");
}`,
  };
  const credentials = payment === "API key" ? '"X-API-Key": "mock-local"'
    : payment === "MPP" ? '"Authorization": "Payment mock-" + id' : '"Payment-Signature": "mock-" + id';
  const policy = source.kind === "tracked" ? `const policyHash = "${source.hash}";`
    : `const policy = ${JSON.stringify(source.policy, null, 2)};
const policyHash = await hashPolicy(policy);`;
  return {
    request: `import { createNanoFetchClient, hashPolicy, parseObservation, verifyLive } from "@nanofetch/sdk";

${policy}
const observedAfterMs = Date.now() - ${age} * 1000;
const id = crypto.randomUUID();
const response = await fetch("/api/observe", {
  method: "POST",
  redirect: "error",
  headers: {
    "Content-Type": "application/json",
    "Idempotency-Key": id,
    ${credentials}
  },
  body: JSON.stringify({ ${source.kind === "tracked" ? "policyHash" : "policy"}, observedAfterMs })
});
if (!response.ok) throw new Error("Observation unavailable");
const result = parseObservation(await response.json());`,
    verify: `const api = createNanoFetchClient({ baseUrl: location.origin });
const session = await api.getSession(result.keyHash);
const check = verifyLive(result, session, policyHash, { observedAfterMs });
if (!check.ok) throw new Error(check.error);
const values = check.values;`,
  };
}

export function Integration({ source, age, payment }: { source: Source; age: string; payment: string }) {
  const examples = browserExamples(source, age, payment);
  return <>
    <p>{source.kind === "sample" || (source.kind === "mock" && payment === "Public preview") ? "Review the local policy and its output schema. This draft has no public feed."
      : payment === "Public preview" ? "Request the feed and check its age. Select paid access to verify a signed result."
      : "Request the feed and verify the signed result in your app. Use these credentials only with the local mock. Keep real API keys on your server."}</p>
    <Tabs defaultValue="request">
      <TabsList aria-label="Integration step">
        <TabsTrigger value="request">Request</TabsTrigger>
        <TabsTrigger value="verify">Verify</TabsTrigger>
      </TabsList>
      {Object.entries(examples).map(([step, code]) => <TabsContent key={step} value={step}>
        <Tabs defaultValue="browser">
          <TabsList aria-label="Platform" variant="line">
            <TabsTrigger value="browser">Browser</TabsTrigger>
            <TabsTrigger value="rust">Rust</TabsTrigger>
            <TabsTrigger value="solidity">Solidity</TabsTrigger>
          </TabsList>
          <TabsContent value="browser">
            <CodeBlock label="Browser · Sample data" code={code} size="sm" wrap />
          </TabsContent>
          <TabsContent value="rust">The local mock provides a TypeScript verifier. Use the browser example to test this flow.</TabsContent>
          <TabsContent value="solidity">Make HTTP requests off-chain. The local mock cannot produce a registration proof for a contract.</TabsContent>
        </Tabs>
      </TabsContent>)}
    </Tabs>
  </>;
}
