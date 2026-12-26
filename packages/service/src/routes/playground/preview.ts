import { hashPolicy, parseResponse as parseExactResponse, ResponseNumber, type Hash, type Policy } from "@nanofetch/sdk";
import { useSignal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import { approvedRequest, previewTransport } from "./draft";

type Transport = Policy["transport"];
type Preview =
  | { kind: "Example" | "Pasted"; text: string }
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

export async function fetchPreview(transport: Transport, signal: AbortSignal): Promise<Preview> {
  const response = await fetch("/api/preview", {
    signal, method: "POST", redirect: "error", credentials: "omit", referrerPolicy: "no-referrer", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(previewRequest(transport)),
  });
  const result = parseExactResponse(await response.text());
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
        return { kind: "Fetched", text: prettyExact(result.data), fetchedAtMs };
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

  function change(transport: Transport) {
    if (previewTransport(transport)) load(transport, 450);
    else paste("");
  }

  function paste(text: string) {
    cancel();
    state.value = { kind: "Pasted", text };
  }
  return { state: state.value, change, load, paste, cancel };
}

export function usePolicyHash(policy: Policy, invalid = false) {
  const digest = useSignal<{ policy: Policy; hash: Hash | "" }>();
  useEffect(() => {
    if (invalid) return;
    let active = true;
    hashPolicy(policy).then(hash => {
      if (active) digest.value = { policy, hash };
    }, () => {
      if (active) digest.value = { policy, hash: "" };
    });
    return () => { active = false; };
  }, [policy, invalid]);
  return !invalid && digest.value?.policy === policy ? digest.value.hash : undefined;
}
