import type { Policy } from "@nanofetch/sdk";
import { useSignal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import { approvedRequest } from "./draft";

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

export async function fetchPreview(transport: Transport, signal: AbortSignal): Promise<Preview> {
  if (!approvedRequest(transport)) throw new Error("Paste a response for this request.");
  const { method, url, body } = transport;
  const response = await fetch("/api/preview", {
    signal, method: "POST", redirect: "error", credentials: "omit", referrerPolicy: "no-referrer", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method, url, body }),
  });
  const result: unknown = await response.json();
  if (result && typeof result === "object") {
    if ("error" in result && typeof result.error === "string") throw new Error(result.error);
    if (response.ok && "data" in result && "fetchedAtMs" in result && typeof result.fetchedAtMs === "number" &&
        Number.isSafeInteger(result.fetchedAtMs) && result.fetchedAtMs > 0 && result.fetchedAtMs <= 8640000000000000) {
      return { kind: "Fetched", text: JSON.stringify(result.data, null, 2), fetchedAtMs: result.fetchedAtMs };
    }
  }
  throw new Error("Invalid preview response.");
}

export function usePreview(initial: Transport) {
  const state = useSignal<Preview>(example(initial));
  const automatic = useRef(false);
  const pending = useRef<AbortController | null>(null);
  function cancel() {
    pending.current?.abort();
    pending.current = null;
  }
  useEffect(() => cancel, []);

  function load(transport: Transport, delay = 0) {
    cancel();
    automatic.current = true;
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

  function change(transport: Transport, reset = false) {
    cancel();
    if (reset) automatic.current = false;
    else if (state.peek().kind === "Pasted" && state.peek().text) return;
    if (automatic.current && approvedRequest(transport)) load(transport, 450);
    else state.value = example(transport);
  }

  function paste(text: string) {
    cancel();
    automatic.current = false;
    state.value = { kind: "Pasted", text };
  }
  return { state: state.value, change, load, paste, cancel };
}
