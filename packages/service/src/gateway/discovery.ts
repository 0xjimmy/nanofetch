import { PAYMENT_NETWORK } from "../payments/index.ts";

const schema = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (description: string, name: string) => ({
  description, content: { "application/json": { schema: schema(name) } },
});
const header = (description: string) => ({ description, schema: { type: "string" } });
const query = (name: string, type = "string") => ({ name, in: "query", schema: { type } });
const id = { name: "id", in: "path", required: true, schema: { type: "string" } };
const hash = { type: "string", pattern: "^[0-9a-f]{64}$" };
const string = { type: "string" };
const count = { type: "integer", minimum: 0 };
const record = { type: "object", additionalProperties: true };
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: "object", properties, required,
});
const array = (items: unknown) => ({ type: "array", items });
const nullable = (item: unknown) => ({ anyOf: [item, { type: "null" }] });
const feedOrPolicy = {
  oneOf: [
    { required: ["feed"], not: { required: ["policy"] } },
    { required: ["policy"], not: { required: ["feed"] } },
  ],
};
const selection = { feed: string, policy: schema("Policy") };
const body = (name: string) => ({
  required: true, content: { "application/json": { schema: schema(name) } },
});
const pricing = { type: "object", additionalProperties: string };
const paymentError = json("The gateway could not complete the observation.", "Error");

export function openApiDocument(prices: Record<string, string>) {
  const offers = Object.entries(prices).map(([evidenceKind, amount]) => ({
    evidenceKind, amount, price: `$${amount}`, currency: "USD", asset: "USDC",
    network: PAYMENT_NETWORK, method: "evm", intent: "charge", protocols: ["mpp", "x402"],
  }));
  return {
    openapi: "3.1.0",
    info: { title: "NanoFetch API", version: "1.0.0", description: "Request and retrieve NanoFetch observations." },
    "x-service-info": { docs: { apiReference: "/openapi.json", llms: "/llms.txt" } },
    paths: {
      "/v1/health": { get: { operationId: "health", responses: { "200": json("Service status.", "Health") } } },
      "/v1/policies": { get: { operationId: "policies", responses: { "200": json("Policy catalog.", "PolicyCatalog") } } },
      "/v1/observe": {
        post: {
          operationId: "observe",
          summary: "Request an observation",
          security: [{ ApiKey: [] }, { Bearer: [] }, {}],
          "x-payment-info": { required: true, offers },
          requestBody: body("ObserveRequest"),
          responses: {
            "200": {
              ...json("Observation, evidence, and receipt.", "Observation"),
              headers: {
                "X-NanoFetch-Job-Id": header("Job identifier."),
                "Payment-Receipt": header("MPP receipt."),
                "PAYMENT-RESPONSE": header("x402 receipt."),
                "X-RateLimit-Remaining": header("Remaining API key quota."),
                "X-RateLimit-Limit": header("Total API key quota."),
              },
            },
            "400": paymentError,
            "401": paymentError,
            "402": {
              description: "Payment is required or the payment failed.",
              headers: {
                "WWW-Authenticate": header("MPP challenge."),
                "PAYMENT-REQUIRED": header("x402 payment terms."),
                "X-NanoFetch-Job-Id": header("Job identifier."),
              },
            },
            "409": paymentError,
            "429": paymentError,
            "501": paymentError,
            "502": paymentError,
          },
        },
      },
      "/v1/jobs/{id}": { get: {
        operationId: "getJob", parameters: [id],
        responses: { "200": json("Job and step status.", "Job"), "404": json("Job not found.", "Error") },
      } },
      "/v1/archive": { get: {
        operationId: "listArchive",
        parameters: [query("feed"), query("evidenceKind"), query("limit", "integer"), query("offset", "integer")],
        responses: { "200": json("Observation summaries.", "ArchiveList"), "400": json("Invalid query.", "Error") },
      } },
      "/v1/archive/{id}": { get: {
        operationId: "getArchive", parameters: [id],
        responses: { "200": json("Archived evidence.", "ArchiveDetail"), "404": json("Observation not found.", "Error") },
      } },
      "/v1/cache": { get: {
        operationId: "getCache", parameters: [query("profileId")],
        responses: { "200": json("Active prover cache entries.", "Cache") },
      } },
      "/v1/verify": { post: {
        operationId: "verify",
        summary: "Decode a payload, verify commitments, and optionally verify a Nitro attestation",
        description: "Decodes the canonical payload and checks commitments; when attestationDoc is supplied, verifies COSE_Sign1 ES384, AWS Nitro P-384 chain, PCRs, and observation time.",
        requestBody: body("VerifyRequest"),
        responses: { "200": json("Payload checks.", "Verification"), "400": json("Invalid payload or policy.", "Verification") },
      } },
      "/openapi.json": { get: { operationId: "openApi", responses: {
        "200": { description: "This OpenAPI document.", content: { "application/json": { schema: record } } },
      } } },
      "/llms.txt": { get: { operationId: "llms", responses: {
        "200": { description: "Agent reference.", content: { "text/plain": { schema: string } } },
      } } },
    },
    components: {
      securitySchemes: {
        ApiKey: { type: "apiKey", in: "header", name: "x-api-key" },
        Bearer: { type: "http", scheme: "bearer" },
      },
      schemas: {
        Policy: object({ version: count, name: string, feedId: hash, request: record, output: array(record), time: record }),
        PolicyCatalog: object({ feeds: array(object({
          name: string, policyHash: hash, requestHash: hash, feedId: hash, policy: schema("Policy"),
        })), measurements: record, pricing, count }),
        ObserveRequest: {
          ...object({
            ...selection,
            evidenceKind: { type: "string", enum: Object.keys(prices), default: "raw-nitro-v2" },
            challenge: hash, expectedPolicyHash: hash, expectedCaHash: hash, caDate: { type: "string", format: "date" },
          }, []),
          ...feedOrPolicy,
        },
        Observation: object({
          jobId: string, observationId: string, feedName: nullable(string), profileId: nullable(string),
          evidenceKind: string, protocolVersion: count, observedAtMs: count, header: record, decoded: record,
          formatted: record, commitments: record, evidence: record, receipt: nullable(record),
          steps: array(record), timings: record,
        }),
        ArchiveSummary: object({
          observationId: string, feedName: nullable(string), evidenceKind: string, protocolVersion: count,
          feedId: hash, policyHash: hash, requestHash: hash, caBundleHash: hash, observedAtMs: count,
          sourceTimestampMs: nullable(count), profileId: nullable(string), decoded: record,
          receipt: nullable(record), createdAtMs: count,
        }),
        ArchiveList: object({ observations: array(schema("ArchiveSummary")), count }),
        ArchiveDetail: { allOf: [schema("ArchiveSummary"), object({ r2Key: string, evidence: record, policy: schema("Policy") }, ["r2Key", "evidence"])] },
        VerifyRequest: {
          ...object({
            ...selection,
            canonicalPayload: { type: "string", contentEncoding: "base64" },
            attestationDoc: { type: "string", contentEncoding: "base64" },
            expectedPolicyHash: hash, expectedCaHash: hash, expectedChallenge: hash,
          }, ["canonicalPayload"]),
          ...feedOrPolicy,
        },
        Verification: object({
          ok: { type: "boolean" }, checks: array(object({ name: string, ok: { type: "boolean" }, detail: string })),
          decoded: record, error: string,
        }, ["ok", "checks"]),
        Health: object({
          ok: { type: "boolean" }, service: string, runtime: string, storage: record, prover: record,
          cacheAdapter: record, measurements: record, pricing,
        }),
        Cache: object({ adapter: string, activeEntries: count, entries: array(record) }),
        Job: object({
          jobId: string, authMode: string, status: string, steps: array(record),
          observationId: nullable(string), error: nullable(schema("Error")),
        }),
        Error: object({ stage: string, code: string, message: string, charged: { type: "boolean" } }, ["code", "message"]),
      },
    },
  };
}

export function llmsText(prices: Record<string, string>, origin: string): string {
  return [
    "# NanoFetch",
    "",
    "> Request a fresh HTTPS observation with evidence from an isolated prover.",
    "",
    "## Request an observation",
    "",
    "1. Get a feed name from `GET /v1/policies`.",
    "2. Send JSON to `POST /v1/observe`. Supply a feed name or an inline policy.",
    "3. Send an API key in `x-api-key` or `Authorization: Bearer` if you have one.",
    "4. If the gateway returns HTTP 402, read `WWW-Authenticate` for MPP or `PAYMENT-REQUIRED` for x402.",
    "5. Sign the payment terms. Resend the same body with `Authorization: Payment` or `PAYMENT-SIGNATURE`.",
    "6. Save the evidence and the `Payment-Receipt` or `PAYMENT-RESPONSE` header.",
    "",
    "The gateway settles only after it decodes and saves the observation. Reuse the same body and paid credential to retrieve a settled result.",
    "",
    ...Object.entries(prices).map(([kind, amount]) => `- \`${kind}\` costs $${amount} in Base Sepolia USDC.`),
    "",
    "Use a funded Base Sepolia account. Set `MPPX_PRIVATE_KEY` in your environment before you run this command.",
    "",
    "~~~sh",
    `npx mppx ${origin}/v1/observe -X POST -H 'Content-Type: application/json' -d '{"feed":"hyperliquid-perp-btc-mark"}'`,
    "~~~",
    "",
    "## Read and check an observation",
    "",
    "- `GET /v1/health` checks the gateway and prover.",
    "- `GET /v1/jobs/{id}` returns the status for an `X-NanoFetch-Job-Id`.",
    "- `GET /v1/archive` lists observations. `GET /v1/archive/{id}` returns the evidence.",
    "- `GET /v1/cache` lists active prover cache entries.",
    "- `POST /v1/verify` decodes a canonical payload and checks its commitments. Use a Nitro or ZK verifier to authenticate the evidence.",
    "- `GET /openapi.json` returns the route schemas.",
    "",
  ].join("\n");
}
