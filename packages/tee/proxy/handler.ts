import {
  authorized, header, isManifest, isPrivateHost, objectBody, proverIp, response, verifyTicket, type Request,
} from "../fleet/service.ts";

type GatewayEvent = Request & {
  httpMethod?: string;
  path?: string;
  queryStringParameters?: unknown;
  multiValueQueryStringParameters?: unknown;
};

const routes = new Map([
  ["GET /health", { prover: false, path: "/health" }],
  ["POST /observe", { prover: false, path: "/observe" }],
  ["GET /prover/health", { prover: true, path: "/health" }],
  ["POST /prover/prove", { prover: true, path: "/prove" }],
]);

const MAX_COMMAND = 65_536 + 1024;
const generation = ["command", "replicaId", "bootGeneration", "sessionGeneration"];
const selector = [...generation, "keyHash"];
const commands = new Map([
  ["boot", [...generation, "ttlSeconds"]],
  ["activate", selector],
  ["retire", selector],
  ["collect", [...selector, "jobId", "attemptGeneration", "policyHash", "policy", "programLimits"]],
]);
const proofFields = ["jobId", "sessionGeneration", "manifestDigest", "evidenceDigest", "releaseTag", "caHash",
  "keyHash", "publicKey", "ttlSeconds", "attestationDocument"];
const keysetProofFields = [...proofFields, "publicKeys"];

function exactFields(data: object, names: string[] | undefined) {
  return names && Object.keys(data).length === names.length && names.every(name => Object.hasOwn(data, name));
}

async function readResponse(upstream: Response, maxBytes: number) {
  const reader = upstream.body?.getReader();
  if (!reader) throw new Error("Empty response");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error("Response too large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const body = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  if (!objectBody({ body }, maxBytes)) throw new Error("Invalid response");
  return body;
}

export function createProxy(env: NodeJS.ProcessEnv, send = fetch) {
  const { COLLECTOR_TOKEN, COLLECTOR_IP, PROVER_TOKEN, TICKET_SECRET, MANIFEST_DIGEST } = env;
  return async (event: GatewayEvent) => {
    if (!COLLECTOR_TOKEN?.trim() || !PROVER_TOKEN?.trim() || !TICKET_SECRET?.trim() ||
        !isManifest(MANIFEST_DIGEST) || !isPrivateHost(COLLECTOR_IP) || COLLECTOR_IP === proverIp) {
      return response(503, { code: "proxy_not_configured" });
    }
    if (!authorized(event, COLLECTOR_TOKEN)) return response(401, { code: "unauthorized" });
    const route = routes.get(`${event.httpMethod} ${event.path}`);
    if (!route || event.queryStringParameters || event.multiValueQueryStringParameters) {
      return response(404, { code: "not_found" });
    }
    const ticket = route.prover
      ? verifyTicket(header(event, "x-prover-ticket"), TICKET_SECRET, MANIFEST_DIGEST) : undefined;
    if (route.prover && !ticket) return response(403, { code: "invalid_ticket" });

    const health = route.path === "/health";
    if (health) {
      if (event.body || event.isBase64Encoded) return response(400, { code: "invalid_request" });
    } else {
      const data = objectBody(event, MAX_COMMAND);
      if (!data || (ticket
        ? data.jobId !== ticket.jobId || data.manifestDigest !== MANIFEST_DIGEST ||
          !exactFields(data, Object.hasOwn(data, "publicKeys") ? keysetProofFields : proofFields)
        : typeof data.command !== "string" || !exactFields(data, commands.get(data.command)))) {
        return response(400, { code: "invalid_request" });
      }
    }

    const origin = ticket ? `http://${ticket.ip}:8081` : `http://${COLLECTOR_IP}:8080`;
    const signal = AbortSignal.timeout(health ? 5000 : 26_000);
    try {
      const upstream = await send(origin + route.path, {
        method: health ? "GET" : "POST",
        headers: {
          Authorization: "Bearer " + (ticket ? PROVER_TOKEN : COLLECTOR_TOKEN),
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        ...(health ? {} : { body: event.body }),
        redirect: "error",
        signal,
      });
      if (!upstream.ok || upstream.redirected) {
        await upstream.body?.cancel();
        return response(upstream.status >= 400 ? upstream.status : 502, { code: "upstream_failed" });
      }
      const body = await readResponse(upstream, route.path === "/observe" ? 140_000 : 16_384);
      return response(upstream.status, body);
    } catch {
      return response(signal.aborted ? 504 : 502, { code: "upstream_unavailable" });
    }
  };
}

export const handler = createProxy(process.env);
