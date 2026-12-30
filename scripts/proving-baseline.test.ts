import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { summarize } from "../packages/research/bench-proving/baseline.ts";

const cli = fileURLToPath(new URL("../packages/research/bench-proving/baseline.ts", import.meta.url));
const output = execFileSync(process.execPath, [cli], { encoding: "utf8" });
const [header, ...lines] = output.trimEnd().split("\n");
const fields = header.split(",");
const rows = lines.map(line => {
  const cells = line.split(",");
  assert.equal(cells.length, fields.length);
  return Object.fromEntries(fields.map((field, index) => [field, cells[index]]));
});

function group(match: Record<string, string>) {
  const found = rows.filter(row => Object.entries(match).every(([key, value]) => row[key] === value));
  assert.equal(found.length, 1, JSON.stringify(match));
  return found[0];
}

test("the five runner configurations keep separate warm proof means and reported verifier means", () => {
  assert.equal(rows.length, 35);
  assert.doesNotMatch(header, /ready|p95/);
  const runners = rows.filter(row => row.source === "registration-runners.csv");
  assert.deepEqual(runners.map(r => [r.engine, r.workers, r.affinity, r.warm_samples, r.prove_ms]), [
    ["native", "12", "0-15", "2", "23626.621"], ["ark", "12", "0-15", "2", "53910.9775"],
    ["ffjs", "12", "0-15", "1", "234654.27"], ["native", "4", "0+2+4+6", "1", "42692.376"],
    ["ark", "4", "0+2+4+6", "1", "93859.618"],
  ]);
  assert.partialDeepStrictEqual(runners[0], { warm_stat: "mean", reported_group_mean_native_verify_ms: "2.9304", verify_ms: "" });
});

test("registration excludes run zero from timing, includes its gas and preserves the stopped attempt", () => {
  const trial = { source: "registration-benchmarks.csv", scope: "synthetic single-feed Nitro" };
  assert.partialDeepStrictEqual(group({ ...trial, backend: "Groth16" }), {
    warm_samples: "3", warm_stat: "median", prove_ms: "23739.254579", verify_ms: "3.053036",
    evm_proof_bytes: "576", gas_samples: "4", registration_tx_gas: "379675",
  });
  assert.partialDeepStrictEqual(group({ ...trial, backend: "PLONK" }), {
    status: "stopped-memory-guard", warm_samples: "0", prove_ms: "", evm_proof_bytes: "", registration_tx_gas: "",
  });
  assert.partialDeepStrictEqual(group({ scope: "ES384-40B control", backend: "Groth16" }), {
    warm_samples: "5", gas_samples: "6", registration_tx_gas: "379713", receipt_check_tx_gas: "166416",
  });
});

test("Binius64 separates cache and FRI settings and pools both document rounds", () => {
  assert.partialDeepStrictEqual(group({ cached_pairs: "1" }), {
    scope: "archive partial cached", prove_ms: "1533.701", verify_ms: "1209.841", fresh_verify_ms: "638.311",
    total_ms: "2794.322", proof_bytes: "1188160", cached_bytes: "594064", public_bytes: "6808",
  });
  assert.equal(group({ scope: "mock control", rate_denominator: "2", fri_query_target: "96" }).total_ms, "1432.704");
  assert.partialDeepStrictEqual(group({ scope: "document_base partial" }), { warm_samples: "6", prove_ms: "891.4575" });
});

test("WHIR converts seconds to milliseconds and counts all six calldata floors", () => {
  assert.partialDeepStrictEqual(group({ source: "whir-es384.csv" }), {
    warm_samples: "5", prove_ms: "2619.579", verify_ms: "288.185", total_ms: "3189.123",
    proof_bytes: "374384", packed_bytes: "353474", gas_samples: "6", proof_only_gas_floor: "14103025",
    registration_tx_gas: "", verification_tx_gas: "",
  });
  const floors = readFileSync(new URL("../docs/research/benchmarks/whir-es384.csv", import.meta.url), "utf8")
    .trim().split("\n").slice(2).map(line => Number(line.split(",").at(-1)));
  assert.equal(floors.sort((a, b) => a - b)[2], 14115410);
});

test("EVM controls count receipt samples separately from registration samples", () => {
  assert.partialDeepStrictEqual(group({ backend: "gnark 0.16.5 one commitment" }), {
    gas_samples: "4", verification_tx_gas: "351272", registration_tx_gas: "379393", receipt_samples: "1",
    receipt_check_tx_gas: "170142", receipt_first_write_tx_gas: "192339", prove_ms: "",
  });
  assert.equal(group({ backend: "gnark PLONK one commitment" }).registration_tx_gas, "428541");
  for (const backend of ["native", "ark", "ffjs"]) {
    assert.partialDeepStrictEqual(group({ backend }), { gas_samples: "1", registration_tx_gas: "379669", receipt_check_tx_gas: "" });
  }
});

test("reject unknown layouts, incomplete samples, duplicates and invalid data before aggregation", () => {
  const file = "registration-benchmarks.csv";
  const csv = readFileSync(new URL(`../docs/research/benchmarks/${file}`, import.meta.url), "utf8");
  for (const invalid of [csv.replace("prove_ms", "prove_s"), csv.replace("576,", ""), csv.replace("verified", "failed"),
    csv.replace("24067.824847", ""), csv.replace("379681", "-1"), csv.replace("379681", "1.5"),
    csv.replace("379681", "NaN"), csv.replace("16770548,", "16770548,999"), csv.slice(0, csv.lastIndexOf("\nES384")),
    csv + csv.split("\n")[1]]) {
    assert.throws(() => summarize(file, invalid), /registration-benchmarks\.csv/);
  }
});

test("the published comparison matches the five source files", () => {
  assert.equal(output, readFileSync(new URL("../docs/research/benchmarks/historical.csv", import.meta.url), "utf8"));
});
