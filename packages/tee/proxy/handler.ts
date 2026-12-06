import { timingSafeEqual } from "node:crypto";
import { Writable } from "node:stream";

export type ProxyEvent = {
  rawPath?: string;
  path?: string;
  httpMethod?: string;
  requestContext?: { http?: { method?: string; path?: string } };
  headers?: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded?: boolean;
};

export interface StreamTarget {
  write(chunk: Uint8Array | string): boolean;
  end(): void;
}

export type StreamFactory = (
  baseStream: StreamTarget,
  metadata: { statusCode: number; headers: Record<string, string> },
) => StreamTarget;

declare global {
  const awslambda: {
    streamifyResponse: (
      fn: (event: ProxyEvent, responseStream: StreamTarget, context: unknown) => Promise<void>,
    ) => unknown;
    HttpResponseStream: {
      from: StreamFactory;
    };
  } | undefined;
}

const ALLOWED_ROUTES = new Map<string, string>([
  ["GET /health", "/health"],
  ["POST /observe", "/observe"],
]);

function getHeader(headers: ProxyEvent["headers"], name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function authorized(headers: ProxyEvent["headers"], token: string): boolean {
  const header = getHeader(headers, "authorization") ?? "";
  const supplied = Buffer.from(header);
  const expected = Buffer.from("Bearer " + token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function sendJson(
  makeStream: StreamFactory,
  baseStream: StreamTarget,
  statusCode: number,
  body: object,
) {
  const out = makeStream(baseStream, {
    statusCode,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
  out.write(JSON.stringify(body));
  out.end();
}

export function createProverProxy(options: {
  targetOrigin: string;
  token: string;
  upstreamToken?: string;
  fetchImpl?: typeof fetch;
  makeStream?: StreamFactory;
}) {
  const token = options.token.trim();
  const origin = options.targetOrigin.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const makeStream: StreamFactory = options.makeStream ?? ((base, meta) => {
    if (typeof awslambda !== "undefined" && awslambda?.HttpResponseStream) {
      return awslambda.HttpResponseStream.from(base, meta);
    }
    return base;
  });

  return async (event: ProxyEvent, responseStream: StreamTarget): Promise<void> => {
    if (!token || !origin) {
      sendJson(makeStream, responseStream, 503, {
        stage: "prover", code: "proxy_not_configured", message: "The prover proxy is not configured.",
      });
      return;
    }
    if (!authorized(event.headers, token)) {
      sendJson(makeStream, responseStream, 401, {
        stage: "auth", code: "unauthorized", message: "Prover bearer authorization required.",
      });
      return;
    }

    const method = (event.httpMethod ?? event.requestContext?.http?.method ?? "").toUpperCase();
    const rawPath = event.path ?? event.rawPath ?? event.requestContext?.http?.path ?? "";
    const route = ALLOWED_ROUTES.get(`${method} ${rawPath}`);
    if (!route) {
      sendJson(makeStream, responseStream, 404, {
        stage: "prover", code: "not_found", message: "Unsupported prover route.",
      });
      return;
    }

    const forwardHeaders = new Headers();
    const accept = getHeader(event.headers, "accept");
    if (accept) forwardHeaders.set("Accept", accept);
    const contentType = getHeader(event.headers, "content-type");
    if (contentType) forwardHeaders.set("Content-Type", contentType);
    const upstreamToken = options.upstreamToken?.trim() || token;
    forwardHeaders.set("Authorization", `Bearer ${upstreamToken}`);

    let body: string | Uint8Array | undefined;
    if (method === "POST" && event.body !== undefined) {
      body = event.isBase64Encoded ? Buffer.from(event.body, "base64") : event.body;
    }

    const timeoutMs = route === "/health" ? 5_000 : 420_000;
    let upstream: Response;
    try {
      upstream = await fetchImpl(`${origin}${route}`, {
        method,
        headers: forwardHeaders,
        ...(body !== undefined ? { body } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      sendJson(makeStream, responseStream, 502, {
        stage: "prover", code: "prover_unreachable", message: "The Nitro parent is unreachable inside the VPC.",
      });
      return;
    }

    const outHeaders: Record<string, string> = {
      "Content-Type": upstream.headers.get("content-type") ?? "application/json",
      "Cache-Control": "no-store",
    };
    const serverTiming = upstream.headers.get("server-timing");
    if (serverTiming) outHeaders["Server-Timing"] = serverTiming;

    const out = makeStream(responseStream, {
      statusCode: upstream.status,
      headers: outHeaders,
    });

    if (!upstream.body) {
      out.end();
      return;
    }
    const reader = upstream.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          out.write(value);
        }
      }
    } finally {
      reader.releaseLock();
      out.end();
    }
  };
}

const privateIp = process.env["NANOFETCH_PROVER_PRIVATE_IP"]?.trim() ?? "";
const parentPort = process.env["NANOFETCH_PARENT_PORT"]?.trim() || "8080";
const proverToken = process.env["NANOFETCH_PROVER_TOKEN"]?.trim() ?? "";

const proxyFn = createProverProxy({
  targetOrigin: privateIp ? `http://${privateIp}:${parentPort}` : "",
  token: proverToken,
  upstreamToken: proverToken,
});

export const handler = typeof awslambda !== "undefined" && awslambda?.streamifyResponse
  ? awslambda.streamifyResponse(proxyFn)
  : async (event: ProxyEvent) => {
    const chunks: Buffer[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        cb();
      },
    });
    await proxyFn(event, sink);
    return { statusCode: 200, body: Buffer.concat(chunks).toString("utf8") };
  };
