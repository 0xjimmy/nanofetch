import type { ObserveFailure, ProverHealth, ProverObserveEnvelope, ProverObserveRequest } from "../types.ts";
import { ZK_EVIDENCE, ZK_UPSTREAM_TIMEOUT_MS } from "./zk.ts";

export type ProverObserveResult =
  | { ok: true; envelope: ProverObserveEnvelope; durationMs: number; stages?: { enclaveMs: number; proofMs: number } }
  | { ok: false; httpStatus: number; failure: ObserveFailure; durationMs: number };

export type ProverStageEvent = {
  name: "fetched";
  enclaveMs: number;
};

export interface ProverObserveOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  health?: ProverHealth;
  onStage?: (stage: ProverStageEvent) => void | Promise<void>;
}

export interface ProverClient {
  readonly configured: boolean;
  health(): Promise<ProverHealth>;
  observe(req: ProverObserveRequest, options?: ProverObserveOptions): Promise<ProverObserveResult>;
}

export interface HttpProverClientOptions {
  baseUrl?: string;
  token?: string;
  access?: { clientId: string; clientSecret: string };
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
  if (!isObject(value) || value.evidenceKind !== ZK_EVIDENCE) return false;
  if (value.protocolVersion !== undefined && !Number.isSafeInteger(value.protocolVersion)) return false;
  for (const key of ["canonicalPayload", "attestationDoc", "profileId", "evmCalldata"]) {
    if (value[key] !== undefined && typeof value[key] !== "string") return false;
  }
  const raw = value.rawEvidence;
  return isObject(raw) && typeof raw.canonicalPayload === "string" && typeof raw.attestationDoc === "string";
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
  if (!isObject(value)) return { ok: false, supportedEvidenceKinds: [] };
  const { version, activeJobs, zkEnabled, profileId, supportedEvidenceKinds } = value;
  const ready = zkEnabled === true || (Array.isArray(supportedEvidenceKinds) && supportedEvidenceKinds.includes(ZK_EVIDENCE));
  return {
    ok: httpOk && value.ok === true && ready,
    supportedEvidenceKinds: ready ? [ZK_EVIDENCE] : [],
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

  private async request(
    path: string,
    method: "GET" | "POST",
    signal: AbortSignal,
    body?: ProverObserveRequest,
    accept = "application/json",
  ) {
    const headers = new Headers({ Accept: accept });
    if (this.options.token) headers.set("Authorization", `Bearer ${this.options.token}`);
    if (this.options.access) {
      headers.set("CF-Access-Client-Id", this.options.access.clientId);
      headers.set("CF-Access-Client-Secret", this.options.access.clientSecret);
    }
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const fetchImpl = this.options.fetch ?? fetch;
    return fetchImpl(this.baseUrl + path, {
      method,
      headers,
      signal,
      redirect: "manual",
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

    const timeout = AbortSignal.timeout(options.timeoutMs ?? this.options.timeoutMs ?? ZK_UPSTREAM_TIMEOUT_MS);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const maxBytes = this.options.maxResponseBytes ?? DEFAULT_MAX_OBSERVE_BYTES;
    try {
      signal.throwIfAborted();
      const accept = options.onStage ? "application/x-ndjson, application/json" : "application/json";
      const response = await this.request("/observe", "POST", signal, req, accept);
      const contentType = response.headers.get("Content-Type") ?? "";
      if (response.ok && /^application\/x-ndjson(?:\s*;|$)/i.test(contentType)) {
        return await this.readNdjsonObserve(response, maxBytes, signal, options.onStage, durationMs, fail);
      }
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
      const elapsed = durationMs();
      const timing = response.headers.get("Server-Timing") ?? "";
      const enclave = /(?:^|,) *enclave;dur=(\d+)(?=,|$)/.exec(timing)?.[1];
      const proof = /(?:^|,) *proof;dur=(\d+)(?=,|$)/.exec(timing)?.[1];
      const stages = enclave !== undefined && proof !== undefined && Number(enclave) + Number(proof) <= elapsed + 2
        ? { enclaveMs: Number(enclave), proofMs: Number(proof) } : undefined;
      return { ok: true, envelope: value, durationMs: elapsed, ...(stages ? { stages } : {}) };
    } catch {
      if (timeout.aborted) return fail(504, { stage: "prover", code: "prover_timeout", message: "The prover request timed out." });
      if (signal.aborted) return fail(499, { stage: "prover", code: "prover_aborted", message: "The prover request was canceled." });
      return fail(502, { stage: "prover", code: "prover_unreachable", message: "The prover could not be reached." });
    }
  }

  private async readNdjsonObserve(
    response: Response,
    maxBytes: number,
    signal: AbortSignal,
    onStage: ProverObserveOptions["onStage"],
    durationMs: () => number,
    fail: (httpStatus: number, failure: ObserveFailure) => ProverObserveResult,
  ): Promise<ProverObserveResult> {
    if (!response.body) {
      return fail(502, { stage: "prover", code: "invalid_prover_response", message: "The prover returned an empty stream." });
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let total = 0;
    let buffer = "";
    const handleLine = async (line: string): Promise<ProverObserveResult | null> => {
      const trimmed = line.trim();
      if (!trimmed) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return fail(502, { stage: "prover", code: "invalid_prover_response", message: "The prover returned malformed NDJSON." });
      }
      if (!isObject(parsed) || typeof parsed.event !== "string") {
        return fail(502, { stage: "prover", code: "invalid_prover_response", message: "The prover returned an invalid stream event." });
      }
      if (parsed.event === "fetched") {
        if (typeof parsed.enclaveMs === "number" && Number.isSafeInteger(parsed.enclaveMs) && parsed.enclaveMs >= 0) {
          await onStage?.({ name: "fetched", enclaveMs: parsed.enclaveMs });
        }
        return null;
      }
      if (parsed.event === "error") {
        const status = typeof parsed.httpStatus === "number" && Number.isInteger(parsed.httpStatus)
          && parsed.httpStatus >= 400 && parsed.httpStatus <= 599 ? parsed.httpStatus : 502;
        return fail(status, parseFailure(parsed.failure ?? parsed, status));
      }
      if (parsed.event === "result") {
        if (!isEnvelope(parsed.envelope)) {
          return fail(502, { stage: "prover", code: "invalid_prover_response", message: "The prover returned an invalid evidence envelope." });
        }
        const elapsed = durationMs();
        const enclaveMs = parsed.enclaveMs;
        const proofMs = parsed.proofMs;
        const stages = typeof enclaveMs === "number" && Number.isSafeInteger(enclaveMs) && enclaveMs >= 0
          && typeof proofMs === "number" && Number.isSafeInteger(proofMs) && proofMs >= 0
          && enclaveMs + proofMs <= elapsed + 2
          ? { enclaveMs, proofMs }
          : undefined;
        return { ok: true, envelope: parsed.envelope, durationMs: elapsed, ...(stages ? { stages } : {}) };
      }
      return null;
    };

    try {
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        signal.throwIfAborted();
        total += next.value.byteLength;
        if (total > maxBytes) {
          void reader.cancel().catch(() => {});
          return fail(502, { stage: "prover", code: "prover_response_too_large", message: "The prover response exceeded the configured size limit." });
        }
        buffer += decoder.decode(next.value, { stream: true });
        for (let idx = buffer.indexOf("\n"); idx !== -1; idx = buffer.indexOf("\n")) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          const done = await handleLine(line);
          if (done) {
            void reader.cancel().catch(() => {});
            return done;
          }
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        const done = await handleLine(buffer);
        if (done) return done;
      }
      return fail(502, { stage: "prover", code: "invalid_prover_response", message: "The prover stream ended before returning evidence." });
    } finally {
      reader.releaseLock();
    }
  }
}
