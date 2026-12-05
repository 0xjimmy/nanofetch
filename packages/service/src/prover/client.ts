import type { ObserveFailure, ProverHealth, ProverObserveEnvelope, ProverObserveRequest } from "../types.ts";

export type ProverObserveResult =
  | { ok: true; envelope: ProverObserveEnvelope; durationMs: number }
  | { ok: false; httpStatus: number; failure: ObserveFailure; durationMs: number };

export interface ProverObserveOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  health?: ProverHealth;
}

export interface ProverClient {
  readonly configured: boolean;
  health(): Promise<ProverHealth>;
  observe(req: ProverObserveRequest, options?: ProverObserveOptions): Promise<ProverObserveResult>;
}

export interface HttpProverClientOptions {
  baseUrl?: string;
  token?: string;
  timeoutMs?: number;
  healthTimeoutMs?: number;
  maxResponseBytes?: number;
  fetch?: typeof fetch;
}

const DEFAULT_MAX_OBSERVE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_HEALTH_BYTES = 64 * 1024;

class ResponseTooLargeError extends Error {
  constructor() {
    super("The prover response exceeded the configured size limit.");
  }
}

async function readBoundedJson(response: Response, maxBytes: number, signal?: AbortSignal): Promise<unknown> {
  const lengthHeader = response.headers.get("Content-Length");
  if (lengthHeader !== null) {
    const parsedLength = Number(lengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      void response.body?.cancel().catch(() => {});
      throw new ResponseTooLargeError();
    }
  }
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let total = 0;
  let text = "";
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      signal?.throwIfAborted();
      total += next.value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new ResponseTooLargeError();
      }
      text += decoder.decode(next.value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  if (!text) return undefined;
  return JSON.parse(text);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isEnvelope(value: unknown): value is ProverObserveEnvelope {
  if (!isObject(value) || typeof value.evidenceKind !== "string" || !value.evidenceKind) return false;
  if (value.protocolVersion !== undefined && !Number.isSafeInteger(value.protocolVersion)) return false;
  for (const key of ["canonicalPayload", "attestationDoc", "profileId", "evmCalldata"]) {
    if (value[key] !== undefined && typeof value[key] !== "string") return false;
  }
  const raw = value.rawEvidence;
  return raw === undefined || (isObject(raw) && ["evidenceKind", "canonicalPayload", "attestationDoc"]
    .every((key) => raw[key] === undefined || typeof raw[key] === "string"));
}

function parseFailure(value: unknown, httpStatus: number): ObserveFailure {
  if (isObject(value)) {
    const failure = isObject(value.failure) ? value.failure : isObject(value.error) ? value.error : value;
    const { stage, code, message, upstreamStatus } = failure;
    if (typeof stage === "string" && typeof code === "string" && typeof message === "string") {
      return {
        stage, code, message,
        ...(typeof upstreamStatus === "number" && Number.isInteger(upstreamStatus) ? { upstreamStatus } : {}),
      };
    }
  }
  return { stage: "prover", code: "prover_http_error", message: `The prover returned HTTP ${httpStatus}.` };
}

function parseHealth(value: unknown, httpOk: boolean): ProverHealth {
  const kinds = new Set(["raw-nitro-v2"]);
  if (!isObject(value)) return { ok: false, supportedEvidenceKinds: [...kinds] };
  const { version, activeJobs, zkEnabled, profileId, supportedEvidenceKinds } = value;
  if (zkEnabled === true) kinds.add("zk");
  if (Array.isArray(supportedEvidenceKinds)) {
    for (const kind of supportedEvidenceKinds) {
      if (typeof kind === "string" && kind) kinds.add(kind);
    }
  }
  return {
    ok: httpOk && value.ok === true,
    supportedEvidenceKinds: [...kinds],
    raw: value,
    ...(typeof version === "number" && Number.isSafeInteger(version) ? { version } : {}),
    ...(typeof activeJobs === "number" && Number.isSafeInteger(activeJobs) ? { activeJobs } : {}),
    ...(typeof zkEnabled === "boolean" ? { zkEnabled } : {}),
    ...(typeof profileId === "string" ? { profileId } : {}),
  };
}

export class HttpProverClient implements ProverClient {
  readonly configured: boolean;
  private readonly baseUrl: string;
  private readonly options: HttpProverClientOptions;

  constructor(options: HttpProverClientOptions) {
    this.options = options;
    this.baseUrl = options.baseUrl?.replace(/\/+$/, "") ?? "";
    this.configured = this.baseUrl.length > 0;
  }

  private async request(path: string, method: "GET" | "POST", signal: AbortSignal, body?: ProverObserveRequest) {
    const headers = new Headers({ Accept: "application/json" });
    if (this.options.token) headers.set("Authorization", `Bearer ${this.options.token}`);
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const fetchImpl = this.options.fetch ?? fetch;
    return fetchImpl(this.baseUrl + path, {
      method,
      headers,
      signal,
      redirect: "error",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async health(): Promise<ProverHealth> {
    if (!this.configured) return { ok: false, supportedEvidenceKinds: [] };
    try {
      const signal = AbortSignal.timeout(this.options.healthTimeoutMs ?? this.options.timeoutMs ?? 5000);
      const response = await this.request("/health", "GET", signal);
      const value = await readBoundedJson(response, DEFAULT_MAX_HEALTH_BYTES, signal);
      return parseHealth(value, response.ok);
    } catch {
      return { ok: false, supportedEvidenceKinds: [] };
    }
  }

  async observe(req: ProverObserveRequest, options: ProverObserveOptions = {}): Promise<ProverObserveResult> {
    const start = performance.now();
    const durationMs = () => Math.round(performance.now() - start);
    const fail = (httpStatus: number, failure: ObserveFailure): ProverObserveResult => ({
      ok: false, httpStatus, failure, durationMs: durationMs(),
    });
    if (!this.configured) {
      return fail(503, { stage: "prover", code: "prover_not_configured", message: "The prover URL is not configured." });
    }

    const timeout = AbortSignal.timeout(options.timeoutMs ?? this.options.timeoutMs ?? 45000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const maxBytes = this.options.maxResponseBytes ?? DEFAULT_MAX_OBSERVE_BYTES;
    try {
      signal.throwIfAborted();
      const response = await this.request("/observe", "POST", signal, req);
      let value: unknown;
      try {
        value = await readBoundedJson(response, maxBytes, signal);
      } catch (error) {
        if (error instanceof ResponseTooLargeError) {
          return fail(502, { stage: "prover", code: "prover_response_too_large", message: error.message });
        }
        signal.throwIfAborted();
      }
      if (!response.ok) return fail(response.status, parseFailure(value, response.status));
      if (!isEnvelope(value)) {
        return fail(502, { stage: "prover", code: "invalid_prover_response", message: "The prover returned an invalid evidence envelope." });
      }
      return { ok: true, envelope: value, durationMs: durationMs() };
    } catch {
      if (timeout.aborted) return fail(504, { stage: "prover", code: "prover_timeout", message: "The prover request timed out." });
      if (signal.aborted) return fail(499, { stage: "prover", code: "prover_aborted", message: "The prover request was canceled." });
      return fail(502, { stage: "prover", code: "prover_unreachable", message: "The prover could not be reached." });
    }
  }
}
