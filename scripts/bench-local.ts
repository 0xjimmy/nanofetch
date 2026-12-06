import { parseArgs } from "node:util";
import { HttpProverClient } from "../packages/service/src/prover/client.ts";
import { httpProofs } from "../packages/service/src/prover/zk.ts";
import { loadConfig } from "./nf/config.ts";
import { measureWarmProofs, verifiedObservation } from "./nf/qualification.ts";

const { values } = parseArgs({ options: { count: { type: "string", default: "100" }, help: { type: "boolean" } } });
if (values.help) {
  console.log("pnpm proof:bench [--count 100]\nSet NANOFETCH_PROVER_URL, NANOFETCH_VERIFIER_URL and NANOFETCH_VERIFIER_TOKEN. The command sends one first request and then the requested number of warm requests.");
} else {
  const count = Number(values.count);
  if (!Number.isSafeInteger(count) || count < 1 || count > 10000) throw new Error("Use a count from 1 through 10000.");
  const url = new URL(process.env.NANOFETCH_PROVER_URL || "http://127.0.0.1:8080");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw new Error("Use HTTPS or a local port for the prover.");
  }
  const prover = new HttpProverClient({ baseUrl: url.href, token: process.env.NANOFETCH_PROVER_TOKEN });
  const proofs = httpProofs({
    url: process.env.NANOFETCH_VERIFIER_URL || "http://127.0.0.1:8791",
    token: process.env.NANOFETCH_VERIFIER_TOKEN || "",
    allowLoopback: true,
  });
  const observe = verifiedObservation(loadConfig().config, prover, proofs);
  const first = await observe();
  const warm = await measureWarmProofs(prover, observe, count);
  console.log(JSON.stringify({ first, ...warm }, null, 2));
}
