// Live NanoFetch V1 curated feed → Stellar Protocol 30 Testnet showcase.
// Never print STELLAR_TESTNET_SECRET or NANOFETCH_API_KEY.
import {
  BLS,
  GNARK,
  HYBRID,
  ML_DSA,
  abiSignature,
  createNanoFetchClient,
  hashPolicy,
  hashRequest,
  parseObservation,
  siblingLeafHashes,
  type Hash,
  type ObservationResult,
  type Policy,
  type SessionRecord,
  type TrackedFeed,
} from "@nanofetch/sdk";
import {
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";
import type { PaymentRequirements } from "@x402/core/types";
import {
  createEd25519Signer,
  DEFAULT_TESTNET_RPC_URL,
  ExactStellarScheme,
  STELLAR_TESTNET_CAIP2,
  USDC_TESTNET_ADDRESS,
} from "@x402/stellar";
import { sha256 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";

const u64 = (n: number) => nativeToScVal(n, { type: "u64" });
const bytes = (value: Uint8Array) => nativeToScVal(value, { type: "bytes" });

function record(fields: Record<string, xdr.ScVal>) {
  return nativeToScVal(new Map(Object.entries(fields)), { type: ["symbol", null] });
}

export function hexBytes(value: string, size?: number): Uint8Array {
  const hex = value.startsWith("0x") ? value.slice(2) : value;
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2) throw new Error("Invalid hex");
  const out = Uint8Array.from(Buffer.from(hex, "hex"));
  if (size !== undefined && out.length !== size) throw new Error("Invalid hex length");
  return out;
}

export function formatPrice(price: bigint): string {
  const digits = price.toString().padStart(9, "0");
  return `${digits.slice(0, -8)}.${digits.slice(-8)}`;
}

export function decodePricePayload(payload: Uint8Array): { price: bigint; tradeTimeMs: bigint } {
  if (payload.length === 32) {
    if (payload.subarray(0, 16).some((byte) => byte !== 0)) throw new Error("Invalid payload padding");
    return { price: BigInt("0x" + Buffer.from(payload.subarray(16)).toString("hex")), tradeTimeMs: 0n };
  }
  if (payload.length === 64) {
    if (payload.subarray(0, 16).some((byte) => byte !== 0) || payload.subarray(32, 56).some((byte) => byte !== 0)) {
      throw new Error("Invalid payload padding");
    }
    return {
      price: BigInt("0x" + Buffer.from(payload.subarray(16, 32)).toString("hex")),
      tradeTimeMs: BigInt("0x" + Buffer.from(payload.subarray(56)).toString("hex")),
    };
  }
  throw new Error("Invalid payload length");
}

export function matchFeed(feeds: TrackedFeed[], symbol: string): TrackedFeed {
  const want = symbol.trim().toUpperCase();
  if (!want) throw new Error("Missing feed symbol");
  const scored = feeds.filter((feed) => {
    const label = feed.label.toUpperCase();
    if (want === "BTCSPOT") return label.includes("BTC") && label.includes("SPOT");
    if (want === "BTCMARK") return label.includes("BTC") && label.includes("MARK") && label.includes("BINANCE");
    if (want === "BTCHL") return label.includes("HYPERLIQUID") && label.includes("BTC");
    return label === want || label.startsWith(`${want}/`) || label.startsWith(`${want} `) || label.includes(` ${want}/`);
  });
  const preferred =
    scored.find((feed) => feed.label.toUpperCase().startsWith(`${want}/USD`)) ??
    scored.find((feed) => feed.schema.length === 1 && feed.schema[0]?.type === "uint128") ??
    scored[0];
  if (!preferred) throw new Error("Unknown feed symbol");
  if (preferred.schema.length !== 1 || preferred.schema[0]?.type !== "uint128") {
    throw new Error("Feed schema is not a curated uint128 price");
  }
  return preferred;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function tagged(tag: string, ...parts: Uint8Array[]): Uint8Array {
  return sha256(concat([Buffer.from(`nanofetch:${tag}:v1`), ...parts]));
}

async function computeFeedId(deployment: Hash, policy: Policy, policyHash: Hash): Promise<Uint8Array> {
  const requestHash = await hashRequest(policy.transport);
  const spec = tagged(
    "spec",
    keccak_256(Buffer.from(abiSignature(policy.program.outputs))),
    hexBytes(policyHash, 32),
    hexBytes(requestHash, 32),
  );
  return tagged("feed", hexBytes(deployment, 32), spec);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function asHash(value: unknown): Hash | undefined {
  return typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value) ? (value as Hash) : undefined;
}

function asCompactKey(value: unknown): Uint8Array | undefined {
  if (typeof value !== "string") return;
  try {
    return hexBytes(value, 1440);
  } catch {
    return;
  }
}

export function collectTrust(value: unknown, into: { deploymentId?: Hash; compactKey?: Uint8Array; keysetV1?: boolean }) {
  if (Array.isArray(value)) {
    for (const item of value) collectTrust(item, into);
    return into;
  }
  if (!isRecord(value)) return into;
  for (const [key, field] of Object.entries(value)) {
    if ((key === "deploymentId" || key === "deployment_id") && asHash(field)) into.deploymentId = asHash(field);
    if (key === "compactKey" || key === "compact_key" || key === "verifier") {
      const compact = asCompactKey(field);
      if (compact) into.compactKey = compact;
    }
    if (key === "keyBinding" && field === "keyset-v1") into.keysetV1 = true;
    if (key === "keyset_v1" && field === true) into.keysetV1 = true;
    collectTrust(field, into);
  }
  return into;
}

async function readJson(url: string): Promise<unknown | undefined> {
  try {
    const response = await fetch(url, { redirect: "error", headers: { Accept: "application/json" } });
    if (!response.ok) return;
    const type = response.headers.get("content-type") ?? "";
    if (!type.includes("json")) return;
    return await response.json();
  } catch {
    return;
  }
}

async function readCompactKey(url: string): Promise<Uint8Array | undefined> {
  try {
    const response = await fetch(url, { redirect: "error" });
    if (!response.ok) return;
    const bytes = new Uint8Array(await response.arrayBuffer());
    return bytes.length === 1440 ? bytes : undefined;
  } catch {
    return;
  }
}

async function loadTrust(base: string) {
  const trust: { deploymentId?: Hash; compactKey?: Uint8Array; keysetV1?: boolean } = {};
  const origin = new URL(base);
  for (const path of ["/api/status", "/api/health", "/api/access", "/status"]) {
    collectTrust(await readJson(new URL(path, origin).href), trust);
  }
  for (const path of ["/compact.key", "/release/compact.key", "/api/compact.key"]) {
    trust.compactKey ??= await readCompactKey(new URL(path, origin).href);
  }
  const envKey = process.env.NANOFETCH_COMPACT_KEY;
  if (!trust.compactKey && envKey) trust.compactKey = hexBytes(envKey, 1440);
  return trust;
}

async function observe(
  base: string,
  policyHash: Hash,
  observedAfterMs: number,
  secret: string,
  apiKey: string | undefined,
  rpcUrl: string,
): Promise<ObservationResult> {
  const url = new URL("/api/observe", base).href;
  const body = JSON.stringify({ policyHash, observedAfterMs });
  const headers = new Headers({
    "Content-Type": "application/json",
    "Idempotency-Key": crypto.randomUUID(),
  });
  if (apiKey) headers.set("X-API-Key", apiKey);
  let response = await fetch(url, { method: "POST", headers, body, redirect: "error" });
  if (response.status === 402 && !apiKey) {
    const challenge = response.headers.get("payment-required");
    if (!challenge) throw new Error("Missing payment challenge");
    const required = decodePaymentRequiredHeader(challenge);
    const accepted = required.accepts.find(
      (offer): offer is PaymentRequirements =>
        isRecord(offer) && offer.scheme === "exact" && offer.network === STELLAR_TESTNET_CAIP2,
    );
    if (!accepted || accepted.asset !== USDC_TESTNET_ADDRESS) throw new Error("Expected stellar:testnet USDC");
    const scheme = new ExactStellarScheme(createEd25519Signer(secret, STELLAR_TESTNET_CAIP2), { url: rpcUrl });
    const signed = await scheme.createPaymentPayload(2, accepted);
    const encoded = signed.payload.transaction;
    if (typeof encoded !== "string") throw new Error("Missing authorization");
    const tx = new Transaction(encoded, Networks.TESTNET);
    const envelope = tx.toEnvelope();
    const transaction =
      envelope.type === "envelopeTypeTx" && envelope.value.tx.ext.type === "sorobanData"
        ? TransactionBuilder.cloneFrom(tx, {
            fee: "1",
            networkPassphrase: Networks.TESTNET,
            sorobanData: envelope.value.tx.ext.value,
          })
            .build()
            .toXdr()
        : encoded;
    headers.set(
      "Payment-Signature",
      encodePaymentSignatureHeader({
        x402Version: 2,
        accepted,
        resource: required.resource,
        payload: { transaction },
      }),
    );
    response = await fetch(url, { method: "POST", headers, body, redirect: "error" });
    const receipt = response.headers.get("payment-response");
    if (receipt) {
      const settled = decodePaymentResponseHeader(receipt);
      if (settled.success && typeof settled.transaction === "string") {
        process.stdout.write(`USDC settlement ${settled.transaction}\n`);
      }
    }
  }
  if (!response.ok) throw new Error("Observation request failed");
  return parseObservation(await response.json());
}

let step = "configuration";
async function main() {
  const secret = process.env.STELLAR_TESTNET_SECRET;
  const apiUrl = process.env.NANOFETCH_API_URL;
  const apiKey = process.env.NANOFETCH_API_KEY;
  const policyHashEnv = process.env.NANOFETCH_POLICY_HASH;
  const symbol = process.env.NANOFETCH_FEED_SYMBOL;
  const existingId = process.env.STELLAR_CONTRACT_ID;
  if (!secret || !StrKey.isValidEd25519SecretSeed(secret) || !apiUrl) {
    throw new Error("Missing live demo configuration");
  }
  if (!policyHashEnv && !symbol) throw new Error("Set NANOFETCH_POLICY_HASH or NANOFETCH_FEED_SYMBOL");
  if (existingId && !StrKey.isValidContract(existingId)) throw new Error("Invalid contract ID");
  const origin = new URL(apiUrl);
  if (origin.protocol !== "https:" && origin.hostname !== "127.0.0.1" && origin.hostname !== "localhost") {
    throw new Error("NANOFETCH_API_URL must be HTTPS");
  }

  const payer = Keypair.fromSecret(secret);
  const rpcUrl = process.env.STELLAR_RPC_URL ?? DEFAULT_TESTNET_RPC_URL;
  const server = new rpc.Server(rpcUrl);
  const api = createNanoFetchClient({ baseUrl: origin.href });

  step = "live feeds and trust";
  const feeds = await api.getFeeds();
  const feed = policyHashEnv
    ? (feeds.find((item) => item.policyHash === policyHashEnv) ?? {
        policyHash: policyHashEnv as Hash,
        label: policyHashEnv,
        category: "Crypto" as const,
        source: origin.hostname,
        schema: [{ name: "price", type: "uint128" }],
        intervalSeconds: 3600,
      })
    : matchFeed(feeds, symbol ?? "");
  if (!/^0x[0-9a-f]{64}$/.test(feed.policyHash)) throw new Error("Unknown policy hash");
  const policy = await api.getPolicy(feed.policyHash);
  if ((await hashPolicy(policy)) !== feed.policyHash) throw new Error("Policy hash mismatch");
  if (policy.program.outputs.length !== 1 || policy.program.outputs[0]?.type !== "uint128") {
    throw new Error("Feed schema is not a curated uint128 price");
  }
  const health = await api.getHealth().catch(() => undefined);
  if (health) process.stdout.write(`Gateway ready=${health.ready} feeds=${health.feeds}\n`);
  const trust = await loadTrust(origin.href);

  step = "Testnet RPC";
  const network = await server.getNetwork();
  if (network.passphrase !== Networks.TESTNET || Number(network.protocolVersion) !== 30) {
    throw new Error("Requires Stellar Testnet Protocol 30");
  }
  const clock = async () => {
    const now = Number((await server.getLatestLedger()).closeTime) * 1000;
    if (!Number.isSafeInteger(now) || now <= 0) throw new Error("Invalid ledger time");
    return now;
  };
  async function build(op: xdr.Operation) {
    const account = await server.getAccount(payer.publicKey());
    return new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(op)
      .setTimeout(90)
      .build();
  }
  async function submit(name: string, op: xdr.Operation, maxFeeStroops = 10_000_000n) {
    step = name;
    const tx = await server.prepareTransaction(await build(op));
    if (BigInt(tx.fee) > maxFeeStroops) throw new Error(`Fee ${tx.fee} exceeds cap ${maxFeeStroops}`);
    tx.sign(payer);
    const sent = await server.sendTransaction(tx);
    if (sent.status !== "PENDING") throw new Error("Submission failed");
    process.stdout.write(`${name} ${sent.hash}\n`);
    const result = await server.pollTransaction(sent.hash, { attempts: 30 });
    if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS || !result.returnValue) {
      throw new Error("Transaction failed");
    }
    return result.returnValue;
  }
  async function simulate(call: xdr.Operation) {
    return server.simulateTransaction(await build(call));
  }

  const address = Address.fromString(payer.publicKey());
  let contract: Contract;
  if (existingId) {
    contract = new Contract(existingId);
    process.stdout.write(`Contract ${contract.contractId()}\n`);
  } else {
    if (!trust.compactKey) throw new Error("Live deployment compact key is unavailable");
    step = "discover deployment";
    let deploymentId = trust.deploymentId;
    if (!deploymentId) {
      const probe = await observe(origin.href, feed.policyHash, Date.now() - 60_000, secret, apiKey, rpcUrl);
      const session = await api.getSession(probe.keyHash);
      deploymentId = session.deploymentId;
    }
    const pinnedFeed = await computeFeedId(deploymentId, policy, feed.policyHash);
    const wasm = await Bun.file(import.meta.dir + "/../target/wasm32v1-none/release/nanofetch_stellar.wasm").bytes();
    const now = await clock();
    const config = record({
      deployment_id: bytes(hexBytes(deploymentId, 32)),
      feed_id: bytes(pinnedFeed),
      revoker: address.toScVal(),
      keyset_v1: nativeToScVal(true),
      max_ttl_seconds: nativeToScVal(86400, { type: "u32" }),
      trusted_from_ms: u64(Math.max(1, now - 86_400_000)),
      trusted_until_ms: u64(now + 7 * 86_400_000),
      max_request_duration_ms: u64(policy.time.maxRequestDurationMs),
      max_age_ms: u64(60_000),
      max_future_skew_ms: u64(1_000),
    });
    const hash = await submit("upload", Operation.uploadContractWasm({ wasm }), 50_000_000n);
    const wasmHash: unknown = scValToNative(hash);
    if (!(wasmHash instanceof Uint8Array) || wasmHash.length !== 32) throw new Error("Invalid Wasm hash");
    const deployed = await submit(
      "deploy",
      Operation.createCustomContract({
        address,
        wasmHash,
        constructorArgs: [config, bytes(trust.compactKey)],
      }),
    );
    contract = new Contract(Address.fromScVal(deployed).toString());
    process.stdout.write(`Contract ${contract.contractId()}\n`);
  }

  step = "live observation";
  const observedAfterMs = Date.now() - 60_000;
  const result = await observe(origin.href, feed.policyHash, observedAfterMs, secret, apiKey, rpcUrl);
  if (result.observedAtMs <= observedAfterMs) throw new Error("Observation missed the cutoff");
  const payload = hexBytes(result.payload);
  const decoded = decodePricePayload(payload);
  const session: SessionRecord = await api.getSession(result.keyHash);
  if (session.deploymentId && trust.deploymentId && session.deploymentId !== trust.deploymentId) {
    throw new Error("Session deployment mismatch");
  }
  const keys = session.publicKeys;
  const mlKey = keys?.[ML_DSA];
  const blsKey = keys?.[BLS] ?? session.publicKey;
  const mlSig = result.signatures?.[ML_DSA];
  const proofHex = session.registrationProofs?.[GNARK] ?? session.registrationProof;
  if (!mlKey || !blsKey || !mlSig || !proofHex) throw new Error("Session is missing dual keys or proof");
  const sibling = siblingLeafHashes(HYBRID, { [BLS]: blsKey, [ML_DSA]: mlKey }, ML_DSA)[0];
  if (!sibling) throw new Error("Missing BLS sibling leaf");
  const mlPublicKey = mlKey;
  const mlSignature = mlSig;
  const blsSibling = sibling;

  const keyHash = hexBytes(session.keyHash, 32);
  const times = record({ issued_at_ms: u64(session.issuedAtMs), expires_at_ms: u64(session.expiresAtMs) });
  step = "session lookup";
  const registered = await simulate(contract.call("session", bytes(keyHash)));
  const already =
    rpc.Api.isSimulationSuccess(registered) &&
    registered.result &&
    scValToNative(registered.result.retval) !== null;
  if (!already) {
    await submit("register", contract.call("register", bytes(keyHash), times, bytes(hexBytes(proofHex, 576))));
  } else {
    process.stdout.write("Session already registered\n");
  }

  function receiptArgs(observation: ObservationResult, tamper = false, stale = false) {
    const sig = hexBytes(mlSignature, 3309);
    if (tamper) sig[0] ^= 1;
    const observed = stale ? observation.observedAtMs - 61_000 : observation.observedAtMs;
    const started = stale ? observed : observation.startedAtMs;
    return [
      record({
        key_hash: bytes(keyHash),
        started_at_ms: u64(started),
        observed_at_ms: u64(observed),
        payload: bytes(hexBytes(observation.payload)),
      }),
      bytes(hexBytes(mlPublicKey, 1952)),
      bytes(sig),
      bytes(hexBytes(blsSibling, 32)),
    ];
  }

  step = "valid receipt simulation";
  const control = await simulate(contract.call("consume_price", ...receiptArgs(result)));
  if (!rpc.Api.isSimulationSuccess(control) || !control.result) throw new Error("Control failed");
  for (const [label, call, reason] of [
    ["tampered", receiptArgs(result, true), /Error\((?:Crypto, InvalidInput|Context, InvalidAction)\)/],
    ["stale", receiptArgs(result, false, true), /Error\(Contract, #9\)/],
  ] as const) {
    step = label + " rejection";
    const simulation = await simulate(contract.call("consume_price", ...call));
    if (!rpc.Api.isSimulationError(simulation) || !reason.test(simulation.error)) {
      throw new Error("Unexpected simulation result");
    }
    process.stdout.write(`Rejected ${label} receipt\n`);
  }

  const onchain: unknown = scValToNative(
    await submit("consume_price", contract.call("consume_price", ...receiptArgs(result))),
  );
  if (!onchain || typeof onchain !== "object" || !("price" in onchain) || typeof onchain.price !== "bigint") {
    throw new Error("Unexpected price");
  }
  if (onchain.price !== decoded.price) throw new Error("On-chain price mismatch");
  const latestSim = await simulate(contract.call("latest"));
  if (!rpc.Api.isSimulationSuccess(latestSim) || !latestSim.result) throw new Error("latest() failed");
  const latest: unknown = scValToNative(latestSim.result.retval);
  process.stdout.write(`Accepted price ${formatPrice(decoded.price)} (${decoded.price})\n`);
  process.stdout.write(`latest ${JSON.stringify(latest, (_, value) => (typeof value === "bigint" ? value.toString() : value))}\n`);
}

if (import.meta.main) {
  main().catch(() => {
    process.stderr.write(`Demo stopped at ${step}. Check transaction status before retrying.\n`);
    process.exitCode = 1;
  });
}
