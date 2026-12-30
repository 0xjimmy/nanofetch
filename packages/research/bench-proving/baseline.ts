import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const headers = {
  "registration-runners.csv": "engine,worker_setting,affinity,sample,proof_seconds,group_warm_mean_seconds,group_mean_native_verify_ms,group_peak_rss_gib,group_peak_child_rss_gib,status",
  "registration-benchmarks.csv": "test,backend,host,index,constraints,witness_ms,prove_ms,verify_ms,evm_proof_bytes,register_gas,register_calldata_bytes,build_ms,decoded_verify_ms,proof_phase_rss_kib,status,compile_ms,solo_solve_ms,srs_generation_ms,setup_ms,portable_gas,atomic_gas,warm_gas,consume_gas,atomic_calldata_bytes,warm_calldata_bytes",
  "proving-benchmarks.csv": "input,cached_pairs,rate_denominator,fri_query_target,run,witness_ms,prove_ms,verify_ms,fresh_verify_ms,total_ms,proof_bytes,cached_bytes,public_bytes",
  "whir-es384.csv": "run,gen,prove,codec,verify,total,bytes,zeros,packed,proof_only_gas_floor",
  "evm-gas.csv": "trial,backend,scope,sample,execution_gas,verification_tx_gas,verification_calldata_bytes,new_registration_tx_gas,registration_calldata_bytes,receipt_check_tx_gas,receipt_first_write_tx_gas",
};

const columns = [
  "source", "scope", "backend", "status", "engine", "workers", "affinity", "cached_pairs", "rate_denominator", "fri_query_target",
  "warm_samples", "warm_stat", "prove_ms", "verify_ms", "decoded_verify_ms", "fresh_verify_ms", "total_ms",
  "reported_group_mean_native_verify_ms", "proof_bytes", "cached_bytes", "public_bytes", "packed_bytes", "evm_proof_bytes",
  "gas_samples", "execution_gas", "verification_tx_gas", "verification_calldata_bytes", "registration_tx_gas",
  "registration_calldata_bytes", "portable_tx_gas", "atomic_tx_gas", "atomic_calldata_bytes", "receipt_samples",
  "receipt_check_tx_gas", "receipt_first_write_tx_gas", "receipt_calldata_bytes", "proof_only_gas_floor",
] as const;
type Source = keyof typeof headers;
type Summary = { source: Source; scope: string; backend: string } & Partial<Record<typeof columns[number], string | number>>;
type Sample = Record<string, number>;

function median(rows: Sample[], field: string, scale = 1) {
  const values = rows.map(row => row[field]).sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  const value = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
  assert(Number.isFinite(value), `Missing ${field}`);
  return Number((value * scale).toFixed(6));
}

// These five archives use unquoted fields. Only the listed samples and missing cells are valid.
function absentFields(row: Record<string, string>) {
  const absent = new Set<string>();
  if (row.test) {
    const synthetic = row.test === "Synthetic-Nitro";
    if (row.index !== "0") absent.add("compile_ms").add("setup_ms");
    if (row.index !== "0" || !synthetic) absent.add("solo_solve_ms");
    if (row.index !== "0" || row.backend !== "PLONK") absent.add("srs_generation_ms");
    if (!synthetic) absent.add("build_ms").add("decoded_verify_ms").add("proof_phase_rss_kib");
    if (synthetic) {
      absent.add("portable_gas").add("atomic_gas").add("warm_gas").add("consume_gas")
        .add("atomic_calldata_bytes").add("warm_calldata_bytes");
      if (row.backend === "PLONK") {
        absent.add("witness_ms").add("prove_ms").add("verify_ms").add("evm_proof_bytes")
          .add("register_gas").add("register_calldata_bytes").add("build_ms").add("decoded_verify_ms");
      }
    }
  }
  if (row.trial && (row.trial !== "gas_control" || row.sample !== "0")) {
    absent.add("receipt_check_tx_gas").add("receipt_first_write_tx_gas");
  }
  return absent;
}

function readSamples(source: Source, csv: string) {
  const [header, ...lines] = csv.replace(/\r?\n$/, "").split(/\r?\n/);
  assert.equal(header, headers[source], `${source} header`);
  const fields = header.split(",");
  const id = fields.findIndex(field => ["sample", "index", "run"].includes(field));
  const samples = new Map<string, Sample>();
  for (const [i, line] of lines.entries()) {
    const location = `${source}:${i + 2}`;
    const cells = line.split(",");
    assert.equal(cells.length, fields.length, location);
    const key = cells.slice(0, id + 1).join(",");
    assert(!samples.has(key), `${location} duplicate sample`);
    const row = Object.fromEntries(fields.map((field, index) => [field, cells[index]]));
    const absent = absentFields(row);
    const sample: Sample = {};
    for (const field of fields.slice(id + 1)) {
      const cell = row[field];
      const label = `${location} ${field}`;
      if (field === "status") {
        const stopped = row.test === "Synthetic-Nitro" && row.backend === "PLONK";
        assert.equal(cell, stopped ? "stopped-memory-guard" : "verified", label);
      } else if (absent.has(field)) {
        assert.equal(cell, "", label);
      } else {
        assert.match(cell, /^\d+(\.\d+)?$/, label);
        const n = Number(cell);
        assert(n <= Number.MAX_SAFE_INTEGER && (n > 0 || ["cached_bytes", "group_peak_child_rss_gib"].includes(field)), label);
        if (!/(_ms|_seconds|_gib)$|^(gen|prove|codec|verify|total)$/.test(field)) assert(Number.isInteger(n), label);
        sample[field] = n;
      }
    }
    if (row.input) {
      assert.equal(sample.cached_bytes > 0, row.input === "archive", `${location} cached_bytes`);
      assert(sample.cached_bytes < sample.proof_bytes && sample.fresh_verify_ms <= sample.verify_ms, location);
    }
    samples.set(key, sample);
  }
  return samples;
}

export function summarize(source: Source, csv: string) {
  const samples = readSamples(source, csv);
  function take(group: (string | number)[], count: number, first = 0) {
    return Array.from({ length: count }, (_, i) => {
      const key = [...group, source === "whir-es384.csv" ? `${i}.0` : i + first].join(",");
      const sample = samples.get(key);
      assert(sample, `${source} missing ${key}`);
      samples.delete(key);
      return sample;
    });
  }

  const result: Summary[] = [];
  const synthetic = "synthetic single-feed Nitro";
  if (source === "registration-runners.csv") {
    for (const workers of [12, 4]) {
      const affinity = workers === 12 ? "0-15" : "0+2+4+6";
      for (const engine of workers === 12 ? ["native", "ark", "ffjs"] : ["native", "ark"]) {
        const rows = take([engine, workers, affinity], workers === 12 && engine !== "ffjs" ? 3 : 2);
        const warm = rows.slice(1);
        const mean = warm.reduce((sum, row) => sum + row.proof_seconds, 0) / warm.length;
        const verify = rows[0].group_mean_native_verify_ms;
        assert(rows.every(row => row.group_mean_native_verify_ms === verify && Math.abs(row.group_warm_mean_seconds - mean) < 0.00005),
          `${source} inconsistent means for ${engine} with ${workers} workers`);
        result.push({ source, scope: synthetic, backend: "Groth16", status: "verified", engine, workers, affinity,
          warm_samples: warm.length, warm_stat: "mean", prove_ms: Number((mean * 1000).toFixed(6)),
          reported_group_mean_native_verify_ms: verify });
      }
    }
  } else if (source === "registration-benchmarks.csv") {
    for (const backend of ["Groth16", "PLONK"]) {
      if (backend === "PLONK") {
        take(["Synthetic-Nitro", backend, "Ryzen 9 6900HS"], 1);
        result.push({ source, scope: synthetic, backend, status: "stopped-memory-guard", warm_samples: 0, gas_samples: 0 });
      } else {
        const rows = take(["Synthetic-Nitro", backend, "Ryzen 9 6900HS"], 4);
        result.push({ source, scope: synthetic, backend, ...registration(rows), decoded_verify_ms: median(rows.slice(1), "decoded_verify_ms") });
      }
      const rows = take(["ES384-40B", backend, "i7-9700F"], 6);
      result.push({ source, scope: "ES384-40B control", backend, ...registration(rows),
        portable_tx_gas: median(rows, "portable_gas"), atomic_tx_gas: median(rows, "atomic_gas"),
        atomic_calldata_bytes: median(rows, "atomic_calldata_bytes"), receipt_samples: rows.length,
        receipt_check_tx_gas: median(rows, "warm_gas"), receipt_first_write_tx_gas: median(rows, "consume_gas"),
        receipt_calldata_bytes: median(rows, "warm_calldata_bytes") });
    }
  } else if (source === "proving-benchmarks.csv") {
    function binius(input: string, cached_pairs: number, rate_denominator: number, fri_query_target: number) {
      const rounds = input.startsWith("document_") ? [input + "_1", input + "_2"] : [input];
      const warm = rounds.flatMap(round => take([round, cached_pairs, rate_denominator, fri_query_target], 4).slice(1));
      const scope = cached_pairs ? "archive partial cached" : input === "mock" ? "mock control" : input + " partial";
      result.push({ source, scope, backend: "Binius64", cached_pairs, rate_denominator, fri_query_target,
        warm_samples: warm.length, warm_stat: "median", prove_ms: median(warm, "prove_ms"), verify_ms: median(warm, "verify_ms"),
        fresh_verify_ms: median(warm, "fresh_verify_ms"), total_ms: median(warm, "total_ms"),
        proof_bytes: median(warm, "proof_bytes"), cached_bytes: median(warm, "cached_bytes"), public_bytes: median(warm, "public_bytes") });
    }
    for (const target of [96, 128]) for (const rate of [2, 4, 8, 16]) binius("mock", 0, rate, target);
    for (const rate of [2, 4, 8]) binius("archive", 2, rate, 96);
    binius("archive", 1, 2, 96);
    for (const variant of ["base", "opt", "fold"]) binius("document_" + variant, 0, 2, 96);
  } else if (source === "whir-es384.csv") {
    const rows = take([], 6);
    const warm = rows.slice(1);
    result.push({ source, scope: "ES384-4485B partial fixed issuer", backend: "Spartan-WHIR",
      warm_samples: warm.length, warm_stat: "median", prove_ms: median(warm, "prove", 1000),
      verify_ms: median(warm, "verify", 1000), total_ms: median(warm, "total", 1000),
      proof_bytes: median(warm, "bytes"), packed_bytes: median(warm, "packed"),
      gas_samples: rows.length, proof_only_gas_floor: median(rows, "proof_only_gas_floor") });
  } else {
    function gas(trial: string, backend: string, scope: string, first = 0) {
      const rows = take([trial, backend, scope], trial === "archrog" ? 1 : 4, first);
      const receipts = rows.filter(row => "receipt_check_tx_gas" in row);
      result.push({ source, scope: trial + " " + scope, backend, gas_samples: rows.length,
        execution_gas: median(rows, "execution_gas"), verification_tx_gas: median(rows, "verification_tx_gas"),
        verification_calldata_bytes: median(rows, "verification_calldata_bytes"),
        registration_tx_gas: median(rows, "new_registration_tx_gas"), registration_calldata_bytes: median(rows, "registration_calldata_bytes"),
        receipt_samples: receipts.length, ...(receipts.length && { receipt_check_tx_gas: median(receipts, "receipt_check_tx_gas"),
          receipt_first_write_tx_gas: median(receipts, "receipt_first_write_tx_gas") }) });
    }
    gas("historical", "gnark 0.16.5", "full synthetic single-feed Nitro + original registry");
    for (const backend of ["ark-groth16 0.6.0 + snarkjs Solidity", "Circom 2.2.3 + snarkjs 0.8.1", "gnark 0.16.5 plain",
      "gnark 0.16.5 one commitment", "gnark PLONK plain", "gnark PLONK one commitment"]) {
      gas("gas_control", backend, "two public limbs + draft registry. No Nitro evidence");
    }
    for (const [first, engine] of ["native", "ark", "ffjs"].entries()) gas("archrog", engine, "full synthetic + original registry", first);
  }
  assert.equal(samples.size, 0, `${source} unexpected samples`);
  return result;
}

function registration(rows: Sample[]) {
  const warm = rows.slice(1);
  return {
    status: "verified", warm_samples: warm.length, warm_stat: "median", prove_ms: median(warm, "prove_ms"),
    verify_ms: median(warm, "verify_ms"), evm_proof_bytes: median(warm, "evm_proof_bytes"),
    gas_samples: rows.length, registration_tx_gas: median(rows, "register_gas"),
    registration_calldata_bytes: median(rows, "register_calldata_bytes"),
  };
}

if (import.meta.main) {
  const lines = [columns.join(",")];
  for (const source of Object.keys(headers) as Source[]) {
    const csv = readFileSync(new URL(`../../../docs/research/benchmarks/${source}`, import.meta.url), "utf8");
    for (const row of summarize(source, csv)) lines.push(columns.map(field => row[field]).join(","));
  }
  process.stdout.write(lines.join("\n") + "\n");
}
