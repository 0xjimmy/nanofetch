import { PROFILE_ID,ZK_EVIDENCE } from "../protocol/statement.ts";
import { PAYMENT_NETWORK } from "../payments/index.ts";
import type { GatewayRuntimeSettings, VariantBrandInfo } from "../types.ts";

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

export function openApiDocument(
  prices: Record<string, string>,
  context?: { brand?: VariantBrandInfo; settings?: GatewayRuntimeSettings },
) {
  const brandName = context?.brand?.name ?? "NanoFetch";
  const settings = context?.settings;
  const network = settings?.payments.network.network ?? PAYMENT_NETWORK;
  const asset = settings?.payments.network.symbol ?? "USDC";
  const offers: Record<string, unknown>[] = [];
  if (settings) {
    for (const evidenceKind of Object.keys(prices)) {
      if (settings.auth.x402.enabled && settings.auth.mpp.enabled && settings.auth.x402.priceUsd === settings.auth.mpp.priceUsd) {
        offers.push({
          evidenceKind, amount: settings.auth.x402.priceUsd, price: `$${settings.auth.x402.priceUsd}`,
          currency: "USD", asset, network, method: "evm", intent: "charge", protocols: ["mpp", "x402"],
        });
      } else {
        if (settings.auth.mpp.enabled) {
          offers.push({
            evidenceKind, amount: settings.auth.mpp.priceUsd, price: `$${settings.auth.mpp.priceUsd}`,
            currency: "USD", asset, network, method: "evm", intent: "charge", protocols: ["mpp"],
          });
        }
        if (settings.auth.x402.enabled) {
          offers.push({
            evidenceKind, amount: settings.auth.x402.priceUsd, price: `$${settings.auth.x402.priceUsd}`,
            currency: "USD", asset, network, method: "evm", intent: "charge", protocols: ["x402"],
          });
        }
      }
    }
  } else {
    for (const [evidenceKind, amount] of Object.entries(prices)) {
      offers.push({
        evidenceKind, amount, price: `$${amount}`, currency: "USD", asset,
        network, method: "evm", intent: "charge", protocols: ["mpp", "x402"],
      });
    }
  }
  return {
    openapi: "3.1.0",
    servers: [{ url: "/" }],
    info: { title: `${brandName} API`, version: "1.0.0", description: `Request and retrieve ${brandName} observations.` },
    "x-service-info": { docs: { apiReference: "/openapi.json", llms: "/llms.txt" } },
    paths: {
      "/v1/health": { get: { operationId: "health", responses: { "200": json("Service status.", "Health") } } },
      "/v1/policies": { get: { operationId: "policies", responses: { "200": json("Policy catalog.", "PolicyCatalog") } } },
      "/v1/observe": {
        post: {
          operationId: "observe",
          summary: "Request an observation",
          security: [{ ApiKey: [] }, { Bearer: [] }, {}],
          parameters: [{
            ...query("jobId"),
            description: "Optional job ID. For an API key retry, send the same job ID, key, and body.",
          }],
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
            "202": {
              ...json("Authorized job accepted. Poll the job until it completes, then read the archive.", "Accepted"),
              headers: { "X-NanoFetch-Job-Id": header("Job identifier."), "Retry-After": header("Seconds before the next poll.") },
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
            "503": paymentError,
            "504": paymentError,
          },
        },
      },
      "/v1/jobs/{id}": { get: {
        operationId: "getJob", parameters: [id],
        responses: { "200": json("Job and step status.", "Job"), "404": json("Job not found.", "Error") },
      } },
      "/v1/archive": { get: {
        operationId: "listArchive",
        parameters: [query("feed"), query("limit", "integer"), query("offset", "integer")],
        responses: { "200": json("Observation summaries.", "ArchiveList"), "400": json("Invalid query.", "Error") },
      } },
      "/v1/archive/{id}": { get: {
        operationId: "getArchive", parameters: [id],
        responses: { "200": json("Archived evidence.", "ArchiveDetail"), "404": json("Observation not found.", "Error") },
      } },

      "/v1/verify": { post: {
        operationId: "verify",
        summary: "Verify a NanoFetch observation proof",
        description: "Checks a complete ZK proof bundle against the caller's policy and challenge.",
        requestBody: body("VerifyRequest"),
        responses: {
          "200": json("Payload checks.", "Verification"),
          "400": json("Invalid payload or policy.", "Verification"),
          "503": json("The native proof verifier is unavailable.", "Verification"),
        },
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
        ProofEnvelope: {...object({
          evidenceKind: {const:ZK_EVIDENCE},profileId:{const:PROFILE_ID},
          publicPayload:{type:"string",contentEncoding:"base64",maxLength:352},
          chainValidFromMs:{type:"string",pattern:"^[1-9][0-9]*$"},chainValidUntilMs:{type:"string",pattern:"^[1-9][0-9]*$"},
          proof:{type:"string",contentEncoding:"base64",minLength:512,maxLength:512},
        }),additionalProperties:false},
        Policy: object({ version: count, name: string, feedId: hash, request: record, output: array(record), time: record }),
        PolicyCatalog: object({ feeds: array(object({
          name: string, policyHash: hash, requestHash: hash, feedId: hash, policy: schema("Policy"),
        })), measurements: record, pricing, count }),
        ObserveRequest: {
          ...object({
            ...selection,
            challenge: hash, expectedPolicyHash: hash, expectedCaHash: hash, caDate: { type: "string", format: "date" },
          }, []),
          ...feedOrPolicy,
        },
        Observation: object({
          jobId: string, observationId: string, feedName: nullable(string), profileId: nullable(string),
          evidenceKind: string, protocolVersion: count, observedAtMs: count, header: record, decoded: record,
          formatted: record, commitments: record, evidence: schema("ProofEnvelope"), receipt: nullable(record),
          steps: array(record), timings: record,
        }),
        ArchiveSummary: object({
          observationId: string, feedName: nullable(string), evidenceKind: string, protocolVersion: count,
          feedId: hash, policyHash: hash, requestHash: hash, caBundleHash: hash, observedAtMs: count,
          sourceTimestampMs: nullable(count), profileId: nullable(string), decoded: record,
          receipt: nullable(record), createdAtMs: count,
        }),
        ArchiveList: object({ observations: array(schema("ArchiveSummary")), count }),
        ArchiveDetail: { allOf: [schema("ArchiveSummary"), object({ r2Key: string, evidence: schema("ProofEnvelope"), policy: schema("Policy") }, ["r2Key", "evidence"])] },
        VerifyRequest: {
          ...object({
            ...selection,
            evidence: schema("ProofEnvelope"),
            expectedPolicyHash: hash, expectedCaHash: hash, expectedChallenge: hash,
          }, ["evidence", "expectedChallenge"]),
          ...feedOrPolicy,
        },
        Verification: object({
          ok: { type: "boolean" }, checks: array(object({ name: string, ok: { type: "boolean" }, detail: string })),
          decoded: record, error: string,
        }, ["ok", "checks"]),
        Health: object({
          ok: { type: "boolean" }, service: string, runtime: string, storage: record, prover: record,
          verifier: record, measurements: record, pricing,
        }),
        Job: object({
          jobId: string, authMode: string, status: string, steps: array(record),
          observationId: nullable(string), error: nullable(schema("Error")),
        }),
        Accepted: object({ jobId: string, status: { const: "accepted" } }),
        Error: object({ stage: string, code: string, message: string, charged: nullable({ type: "boolean" }) }, ["code", "message"]),
      },
    },
  };
}

export function llmsText(
  prices: Record<string, string>,
  origin: string,
  context?: { brand?: VariantBrandInfo; settings?: GatewayRuntimeSettings },
): string {
  const brandName = context?.brand?.name ?? "NanoFetch";
  const defaultFeed = context?.brand?.defaultFeed || "hyperliquid-perp-btc-mark";
  const settings = context?.settings;
  const networkName = settings?.payments.network.name ?? "Base Sepolia";
  const asset = settings?.payments.network.symbol ?? "USDC";
  const priceLines: string[] = [];
  if (settings) {
    if (settings.auth.mpp.enabled) {
      priceLines.push(`- \`zk-nitro-v3\` (MPP) costs $${settings.auth.mpp.priceUsd} in ${networkName} ${asset}.`);
    }
    if (settings.auth.x402.enabled) {
      priceLines.push(`- \`zk-nitro-v3\` (x402) costs $${settings.auth.x402.priceUsd} in ${networkName} ${asset}.`);
    }
    if (!settings.auth.mpp.enabled && !settings.auth.x402.enabled) {
      priceLines.push("- Machine payments are currently disabled; authenticate with an API key.");
    }
  } else {
    for (const [kind, amount] of Object.entries(prices)) {
      priceLines.push(`- \`${kind}\` costs $${amount} in ${networkName} ${asset}.`);
    }
  }
  return [
    `# ${brandName}`,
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
    "The gateway settles only after it verifies and saves the ZK observation. Reuse the same body and paid credential to retrieve a settled result.",
    "If the gateway returns HTTP 202, poll `GET /v1/jobs/{jobId}`. When the job completes, read `GET /v1/archive/{observationId}`. Resend the same body and paid credential to retrieve the full receipt.",
    "For an API key retry, send the same key, body, and `?jobId=job_<uuid>`.",
    "",
    ...priceLines,
    "",
    `Use a funded ${networkName} account. Set \`MPPX_PRIVATE_KEY\` in your environment before you run this command.`,
    "",
    "~~~sh",
    `npx mppx ${origin}/v1/observe -X POST -H 'Content-Type: application/json' -d '{"feed":"${defaultFeed}"}'`,
    "~~~",
    "",
    "## Read and check an observation",
    "",
    "- `GET /v1/health` checks the gateway and prover.",
    "- `GET /v1/jobs/{id}` returns the status for an `X-NanoFetch-Job-Id`.",
    "- `GET /v1/archive` lists observations. `GET /v1/archive/{id}` returns the evidence.",
    "- `POST /v1/verify` checks the observation proof against the expected feed, CA, request, and challenge.",
    "- `GET /openapi.json` returns the route schemas.",
    "",
  ].join("\n");
}
