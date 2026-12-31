import type { Policy } from "@nanofetch/sdk";
import { useSignal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import { Button } from "@/components/ui/button";
import { FieldDescription, FieldError, FieldLabel, FieldSet } from "@/components/ui/field";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import type { VerifyPayload, verifyInWorkerPayload } from "./verify-worker";

type Result = Awaited<ReturnType<typeof verifyInWorkerPayload>>;
type Props = { policy: Policy; ageMs: number; verifierUrl: string };

export function Verify({ policy, ageMs, verifierUrl }: Props) {
  const worker = useRef<Worker | null>(null);
  const mode = useSignal<VerifyPayload["mode"]>("live");
  const state = useSignal<Result | "loading">();
  useEffect(() => () => worker.current?.terminate(), []);

  function verify(form: HTMLFormElement) {
    if (worker.current) return;
    const data = new FormData(form);
    const suite = data.get("suite");
    if (suite !== "bls" && suite !== "ml" && suite !== "both") return;
    const id = crypto.randomUUID();
    state.value = "loading";
    function finish(result: Result) {
      worker.current?.terminate();
      worker.current = null;
      state.value = result;
    }
    const fail = () => finish({ id, ok: false, error: "The browser could not run the verifier." });
    try {
      const task = worker.current = new Worker(verifierUrl, { type: "module" });
      task.onmessage = ({ data }: MessageEvent<Result>) => data.id === id ? finish(data) : fail();
      task.onerror = task.onmessageerror = fail;
      task.postMessage({
        id, policy, suite, mode: mode.value, maxAgeMs: ageMs, manifest: data.get("manifest"),
        pins: data.get("pins"), session: data.get("session"), observation: data.get("observation"),
      } satisfies VerifyPayload);
    } catch { fail(); }
  }

  const result = state.value;
  const busy = result === "loading";
  return <details class="rounded-md border p-4">
    <summary class="cursor-pointer font-medium focus-visible:outline-ring">Verify locally in browser</summary>
    <form class="mt-4 space-y-4" onInput={() => { state.value = undefined; }}
      onSubmit={event => { event.preventDefault(); verify(event.currentTarget); }}>
      <FieldSet disabled={busy} class="min-w-0">
        <FieldDescription>Use pins from a trusted source. Your browser checks the current policy. The JSON stays on this device.</FieldDescription>
        <div class="grid gap-3 sm:grid-cols-2">
          {["manifest", "pins", "session", "observation"].map(name => <FieldLabel key={name} class="min-w-0">
            {name[0]!.toUpperCase() + name.slice(1)} JSON
            <Textarea name={name} required maxLength={140_000} rows={2} spellcheck={false} class="font-mono" />
          </FieldLabel>)}
        </div>
        <RadioGroup name="suite" aria-label="Signature suite" class="flex flex-wrap gap-4">
          <FieldLabel><RadioGroupItem required value="bls" /> BLS12-381</FieldLabel>
          <FieldLabel><RadioGroupItem required value="ml" /> ML-DSA-65 (PQ)</FieldLabel>
          <FieldLabel><RadioGroupItem required value="both" /> Both (Hybrid)</FieldLabel>
        </RadioGroup>
        <RadioGroup aria-label="Verification mode" value={mode} class="flex flex-wrap gap-4">
          <FieldLabel><RadioGroupItem value="live" /> Live</FieldLabel>
          <FieldLabel><RadioGroupItem value="history" /> History</FieldLabel>
        </RadioGroup>
        <FieldDescription>{mode.value === "live" ? `Require an observation less than ${ageMs} ms old.`
          : "Check historical trust only. Do not use this result as a live value."}</FieldDescription>
        <Button type="submit" disabled={busy} class="self-start">{busy ? "Verifying…" : "Verify"}</Button>
      </FieldSet>
      <div aria-live="polite">
        {busy ? "Checking the proof and receipt…" : result?.ok ? <>
          <p>Verified {mode.value} · {result.durationMs.toFixed(1)} ms · observedAtMs {result.observedAtMs}</p>
          <pre class="mt-2 overflow-auto text-sm">{JSON.stringify(result.decoded,
            (_, value) => typeof value === "bigint" ? value.toString() : value, 2)}</pre>
        </> : <FieldError>{result?.error}</FieldError>}
      </div>
    </form>
  </details>;
}
