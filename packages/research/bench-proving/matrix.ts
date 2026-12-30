import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";

// One file per candidate. The operator supplies the independent replay results.
const text = { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9._+:/ -]*$" };
const count = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const positive = { type: "number", exclusiveMinimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const nonnegative = { type: "number", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const hash = { type: "string", pattern: "^0x[0-9a-f]{64}$" };
const flag = { type: "boolean" };
const metadata = {
  corpus_sha256: hash, statement_sha256: hash, artifacts_sha256: hash,
  scheme: text, backend_rev: text, prover_host: text, setup_type: text, wrapper_scheme: text,
  full_chain_private: { const: true }, extra_disclosure: { const: "none" }, zk_hiding_audited: flag,
  negative_replay_passed: { const: true }, constraints_or_cycles: count,
  pk_bytes: { ...count, minimum: 0 }, vk_bytes: { ...count, minimum: 0 }, proof_bytes: count,
  peak_rss_gib: positive, peak_vram_gib: nonnegative, native_verify_ms: positive,
  wasm_verify_ms: positive, evm_register_gas: count, solana_register_cu: count, solana_tx_bytes: count,
};
function closed(properties: object) {
  return { type: "object", additionalProperties: false, required: Object.keys(properties), properties };
}

const outcome = { enum: ["verified", "timeout", "capacity", "interrupted"] };
const ready = closed({ elapsed_ms: positive, outcome });
const cold = closed({
  elapsed_ms: positive, outcome,
  // Billed time includes interrupted attempts. A second item pays for the single fallback.
  charges: {
    type: "array", maxItems: 2,
    items: closed({ billed_seconds: count, hourly_usd: positive }),
  },
});
type Attempt = { elapsed_ms: number; outcome: string };
type Trial = {
  metadata: Record<keyof typeof metadata, string | number | boolean> & { corpus_sha256: string; statement_sha256: string };
  ready: Attempt[];
  cold: (Attempt & { charges: { billed_seconds: number; hourly_usd: number }[] })[];
};
const validate = new Ajv2020().compile<Trial>(closed({
  metadata: closed(metadata),
  ready: { type: "array", minItems: 100, items: ready },
  cold: { type: "array", minItems: 10, items: cold },
}));

function stats(attempts: Attempt[]) {
  const times = attempts.filter(a => a.outcome === "verified").map(a => a.elapsed_ms).sort((a, b) => a - b);
  assert(times.length, "No verified samples");
  const p95 = times[Math.ceil(times.length * 0.95) - 1];
  return {
    attempts: attempts.length, failures: attempts.length - times.length,
    timeouts: attempts.filter(a => a.outcome === "timeout").length,
    p50: times[Math.ceil(times.length / 2) - 1], p95,
  };
}

export function matrix(inputs: unknown[]) {
  assert(inputs.length, "Supply one JSON file per candidate");
  const fields = Object.keys(metadata) as (keyof typeof metadata)[];
  const columns = [...fields, "ready_attempts", "ready_failures", "ready_timeouts", "ready_p50_ms", "ready_p95_ms",
    "cold_attempts", "cold_failures", "cold_timeouts", "cold_p50_ms", "cold_p95_ms", "billed_seconds", "usd_per_renewal"];
  const lines = [columns.join(",")];
  let corpus: string | undefined;
  let statement: string | undefined;
  for (const trial of inputs) {
    assert(validate(trial), JSON.stringify(validate.errors));
    const meta = trial.metadata;
    corpus ??= meta.corpus_sha256;
    statement ??= meta.statement_sha256;
    assert(meta.corpus_sha256 === corpus && meta.statement_sha256 === statement, "Mixed corpus or statement");
    let seconds = 0;
    let cost = 0;
    for (const attempt of trial.cold) {
      assert(attempt.charges.length || attempt.outcome === "capacity", "Missing billed attempt");
      for (const charge of attempt.charges) {
        seconds += charge.billed_seconds;
        cost += charge.billed_seconds * charge.hourly_usd / 3600;
      }
    }
    const warmStats = stats(trial.ready);
    const coldStats = stats(trial.cold);
    const renewals = coldStats.attempts - coldStats.failures;
    lines.push([...fields.map(name => meta[name]), ...Object.values(warmStats), ...Object.values(coldStats),
      seconds, (cost / renewals).toFixed(6)].join(","));
  }
  return lines.join("\n");
}

if (import.meta.main) console.log(matrix(process.argv.slice(2).map(path => JSON.parse(readFileSync(path, "utf8")))));
