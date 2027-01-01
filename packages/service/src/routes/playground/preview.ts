import { hashPolicy, parseResponse as parseExactResponse, ResponseNumber, type Hash, type Policy } from "@nanofetch/sdk";
import { useSignal, type ReadonlySignal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import { approvedRequest, previewTransport } from "./draft";

type Transport = Policy["transport"];
type Preview =
  | { kind: "Example"; text: string }
  | { kind: "Pasted"; text: string; pastedAtMs?: number }
  | { kind: "Fetched"; text: string; fetchedAtMs: number }
  | { kind: "Loading"; text: "" }
  | { kind: "Failed"; text: ""; error: string };

function example(transport: Transport): Preview {
  const entry = approvedRequest(transport);
  return entry ? { kind: "Example", text: JSON.stringify(entry.example, null, 2) } : { kind: "Pasted", text: "" };
}

export function previewRequest({ method, url, body, headers }: Transport) {
  return { method, url, ...(body !== undefined && { body }), ...(headers?.length && { headers }) };
}

function prettyExact(value: unknown, indent = 0): string {
  if (value instanceof ResponseNumber) return value.source;
  const pad = " ".repeat(indent);
  const child = " ".repeat(indent + 2);
  if (Array.isArray(value)) {
    return value.length ? "[\n" + value.map(item => child + prettyExact(item, indent + 2)).join(",\n") + "\n" + pad + "]" : "[]";
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    return entries.length
      ? "{\n" + entries.map(([k, v]) => child + JSON.stringify(k) + ": " + prettyExact(v, indent + 2)).join(",\n") + "\n" + pad + "}"
      : "{}";
  }
  return JSON.stringify(value);
}

function compactExact(value: unknown): string {
  if (value instanceof ResponseNumber) return value.source;
  if (Array.isArray(value)) return "[" + value.map(item => compactExact(item)).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.entries(value).map(([k, v]) => JSON.stringify(k) + ":" + compactExact(v)).join(",") + "}";
  }
  return JSON.stringify(value);
}

export async function fetchPreview(transport: Transport, signal: AbortSignal): Promise<Preview> {
  const response = await fetch("/api/preview", {
    signal, method: "POST", redirect: "error", credentials: "omit", referrerPolicy: "no-referrer", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(previewRequest(transport)),
  });
  const raw = await response.text();
  const result = parseExactResponse(raw);
  if (result && typeof result === "object" && !(result instanceof ResponseNumber)) {
    if ("error" in result) {
      const { error } = result;
      if (typeof error === "string") throw new Error(error);
      if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
        throw new Error(error.message);
      }
    }
    if (response.ok && "data" in result && "fetchedAtMs" in result && result.fetchedAtMs instanceof ResponseNumber) {
      const fetchedAtMs = Number(result.fetchedAtMs.source);
      if (Number.isSafeInteger(fetchedAtMs) && fetchedAtMs > 0 && fetchedAtMs <= 8640000000000000) {
        const text = raw.length <= 32_768 ? prettyExact(result.data) : compactExact(result.data);
        return { kind: "Fetched", text, fetchedAtMs };
      }
    }
  }
  throw new Error("Invalid preview response.");
}

export function usePreview(initial: Transport) {
  const state = useSignal<Preview>(example(initial));
  const pending = useRef<AbortController | null>(null);
  function cancel() {
    pending.current?.abort();
    pending.current = null;
  }
  useEffect(() => cancel, []);

  function load(transport: Transport, delay = 0) {
    cancel();
    const controller = new AbortController();
    pending.current = controller;
    state.value = { kind: "Loading", text: "" };
    const timer = setTimeout(async () => {
      try {
        const result = await fetchPreview(transport, controller.signal);
        if (!controller.signal.aborted) state.value = result;
      } catch (error) {
        if (!controller.signal.aborted) state.value = {
          kind: "Failed", text: "", error: error instanceof Error ? error.message : "Could not fetch the response.",
        };
      }
    }, delay);
    controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  }

  function reset(transport: Transport, autoFetch = false) {
    if (autoFetch && previewTransport(transport)) return load(transport, 0);
    cancel();
    state.value = autoFetch ? { kind: "Pasted", text: "" } : example(transport);
  }

  function change(transport: Transport) {
    const sample = state.peek();
    if (sample.kind === "Pasted" && sample.text.trim()) return cancel();
    if (previewTransport(transport)) load(transport, 450);
    else paste("");
  }

  function paste(text: string) {
    cancel();
    state.value = { kind: "Pasted", text, pastedAtMs: Date.now() };
  }
  return {
    get state() { return state.value; },
    signal: state as ReadonlySignal<Preview>,
    reset, change, load, paste, cancel,
  };
}

export function usePolicyHash(policy: Policy, invalid = false) {
  const digest = useSignal<{ policy: Policy; hash: Hash | "" }>();
  useEffect(() => {
    if (invalid) return;
    let active = true;
    const delay = digest.peek() ? 150 : 0;
    const timer = setTimeout(() => {
      hashPolicy(policy).then(hash => {
        if (active) digest.value = { policy, hash };
      }, () => {
        if (active) digest.value = { policy, hash: "" };
      });
    }, delay);
    return () => { active = false; clearTimeout(timer); };
  }, [policy, invalid]);
  return !invalid && digest.value?.policy === policy ? digest.value.hash : undefined;
}
