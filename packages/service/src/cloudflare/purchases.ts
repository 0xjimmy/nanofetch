import type { D1Database, D1PreparedStatement } from "worker-types";
import { authorizationTerms, type Product } from "@nanofetch/sdk";
import { sha256, stringToBytes } from "viem";
import { archiveScope } from "./archive.ts";
import type { GatewayConfig } from "./config.ts";
import { checkSettled, paymentOffer, type Payment } from "./payments.ts";

export interface PurchaseParams {
  db: D1Database;
  config: GatewayConfig;
  mppSecretKey?: string;
  tokenFor?: (name: string) => string | undefined;
  request: Request;
  product: Product;
  terms: string;
  run: () => Promise<Response>;
  eligible?: () => boolean;
  stage?: (body: string, claim: { buyer: string; id: string }) => Promise<D1PreparedStatement[]>;
}

type Identity = Payment | { method: "api"; buyer: string; hash: string };
type Claim = { buyer: string; id: string };
type Outcome = { body: string; headers: [string, string][] };
type Frozen = { authorization: Payment["authorization"]; outcome: Outcome };
type Purchase = {
  buyer: string;
  request_id: string;
  terms: string;
  signed: number;
} & (
  | { status: "pending" }
  | { status: "settling"; settlement_json: string }
  | { status: "success"; outcome_object: string }
);

const cache = "private, no-store";

function error(status: number, code: string, message: string, headers = new Headers()) {
  headers.set("Cache-Control", cache);
  return Response.json({ error: { code, message } }, { status, headers });
}

const unconfigured = () => error(503, "PAYMENT_UNCONFIGURED", "Payment is unavailable.");
const expired = () => error(402, "PAYMENT_EXPIRED", "The payment authorization expired.");
const lost = () => error(503, "PURCHASE_EXPIRED", "The reservation expired or access changed.");
const pending = () => error(503, "SETTLEMENT_PENDING", "Retry to check payment settlement.");
const conflict = () => error(409, "PURCHASE_CONFLICT", "The retry key or payment belongs to another purchase.");

function deliver(outcome: Outcome) {
  const headers = new Headers(outcome.headers);
  headers.set("Cache-Control", cache);
  return new Response(outcome.body, { headers });
}

function bind(params: PurchaseParams, method: Identity["method"]) {
  return JSON.stringify([archiveScope(params.config), params.config.pool?.sharingGroup ?? "", params.terms, authorizationTerms(params.config.access, method, params.product)]);
}

async function authenticate(params: PurchaseParams): Promise<Identity | Response> {
  const { request, config, db, product, mppSecretKey } = params;
  const { methods } = config.access;
  const key = request.headers.get("X-API-Key");
  const signature = request.headers.get("Payment-Signature");
  const auth = request.headers.get("Authorization");
  const count = [key, signature, auth].filter(value => value !== null).length;
  if (count > 1) return error(400, "INVALID_ACCESS", "Use one access method.");
  const offer = (method: Payment["method"]) => methods[method] && paymentOffer(
    config.payments, method, methods[method][product], request.url, bind(params, method), mppSecretKey, params.tokenFor,
  );
  if (!count) {
    const headers = new Headers();
    for (const method of ["x402", "mpp"] as const) {
      const quote = offer(method);
      if (quote) headers.set(...await quote.challenge());
    }
    if (headers.has("Payment-Required") || headers.has("WWW-Authenticate")) {
      return error(402, "PAYMENT_REQUIRED", "Supply a payment credential.", headers);
    }
    return methods.api ? error(401, "API_KEY_REQUIRED", "Supply an API key.") : unconfigured();
  }
  const method = key !== null ? "api" : signature !== null ? "x402" : "mpp";
  if (!methods[method]) return error(403, "ACCESS_DISABLED", "This access method is disabled.");
  if (key !== null) {
    const hash = sha256(stringToBytes(key)).slice(2);
    const active = key && await db.prepare("SELECT id FROM api_keys WHERE key_hash = ? AND revoked = 0")
      .bind(hash).first();
    if (!active) return error(401, "INVALID_API_KEY", "The API key is invalid or revoked.");
    return { method: "api", buyer: "api:" + hash, hash };
  }
  const quote = offer(signature !== null ? "x402" : "mpp");
  if (!quote) return unconfigured();
  const payment = await quote.authenticate(signature ?? auth ?? "").catch(() => undefined);
  if (payment && "method" in payment) return payment;
  if (payment && await db.prepare("SELECT 1 FROM purchase_claims WHERE claim = ?").bind(payment.mismatch).first()) {
    return conflict();
  }
  return error(402, "INVALID_PAYMENT", "The payment credential is invalid.");
}

async function reserve(params: PurchaseParams, identity: Identity, retry: string | null) {
  const { db, config } = params;
  const { buyer, method } = identity;
  const id = crypto.randomUUID();
  const terms = bind(params, method);
  const retryKey = retry && "retry:" + sha256(stringToBytes(JSON.stringify([buyer, retry])));
  const payment = identity.method === "api" ? null : identity.paymentId;
  // EIP-3009 consumes one nonce per payer, even if the payer signs different validity times.
  const nonce = identity.method === "api" || !identity.authorization ? null : JSON.stringify([
    config.payments.network, config.payments.tokenAddress.toLowerCase(),
    identity.authorization.from, identity.authorization.nonce,
  ]);
  const now = Date.now();
  const stale = identity.method !== "api" && identity.expiresAt <= now;
  const quota = method === "api" ? config.access.methods.api : undefined;
  const window = (quota?.windowSeconds ?? 1) * 1000;
  const start = now - now % window;
  const lease = now + config.deadlineSeconds * 1000;
  const lookup = "SELECT buyer, request_id FROM purchase_claims WHERE claim IN (?, ?)";
  const owner = `(buyer = ? AND request_id = ?) OR (buyer, request_id) IN (${lookup})`;

  // D1 serializes this batch. Claim both retry aliases and signed payments, including on replay.
  const statements = [
    db.prepare("DELETE FROM purchases WHERE buyer = ? AND status = 'pending' AND lease_until_ms <= ?").bind(buyer, now),
    db.prepare(`INSERT INTO purchases (buyer, request_id, terms, retry_key, payment_id, status, reserved_ms, lease_until_ms)
      SELECT ?, ?, ?, ?, ?, 'pending', ?, ?
      WHERE NOT EXISTS (${lookup}) AND NOT EXISTS (SELECT 1 FROM purchase_claims WHERE claim = ?) AND ? = 0 AND
        (? IS NULL OR (SELECT count(*) FROM purchases WHERE buyer = ? AND reserved_ms >= ?) < ?)`)
      .bind(buyer, id, terms, retryKey, payment, now, lease, retryKey, payment, nonce,
        Number(stale), quota?.units ?? null, buyer, start, quota?.units ?? null),
  ];
  if (nonce) statements.push(db.prepare(`INSERT INTO purchase_claims (claim, buyer, request_id)
    SELECT ?, buyer, request_id FROM purchases WHERE buyer = ? AND request_id = ?`).bind(nonce, buyer, id));
  for (const claim of [retryKey, payment]) {
    if (!claim || stale) continue;
    statements.push(db.prepare(`INSERT OR IGNORE INTO purchase_claims (claim, buyer, request_id)
      SELECT ?, buyer, request_id FROM purchases WHERE buyer = ? AND terms = ? AND (${owner})`)
      .bind(claim, buyer, terms, buyer, id, retryKey, payment));
  }
  statements.push(db.prepare(`SELECT *, EXISTS (SELECT 1 FROM purchase_claims WHERE claim = ?
      AND buyer = purchases.buyer AND request_id = purchases.request_id) AS signed
    FROM purchases WHERE ${owner}`).bind(payment, buyer, id, retryKey, payment));
  const rows = (await db.batch<Purchase>(statements)).at(-1)!.results;
  const row = rows[0];
  if (!row && payment) return stale ? expired() : conflict();
  if (!row) return error(429, "QUOTA_EXCEEDED", "No API quota remains in this window.");
  if (rows.length !== 1 || row.buyer !== buyer || row.terms !== terms) return conflict();
  if (stale && (!row.signed || row.status === "pending")) return expired();
  if (row.status === "success") return deliver(JSON.parse(row.outcome_object));
  if (row.status === "settling") {
    if (identity.method === "api") return conflict();
    return reconcile(params, identity, row).catch(pending);
  }
  if (row.request_id !== id) return error(503, "PURCHASE_PENDING", "The purchase is in progress.");
  return { buyer, id };
}

async function commit(db: D1Database, update: D1PreparedStatement, records: D1PreparedStatement[]) {
  if (!records.length) return (await update.run()).meta.changes === 1;
  // A zero-row UPDATE does not abort a batch. Enforce the precondition before any archive write.
  const guard = db.prepare(`INSERT INTO purchase_claims (claim, buyer, request_id)
    SELECT NULL, '', '' WHERE changes() <> 1`);
  try {
    const [result] = await db.batch([update, guard, ...records]);
    return result?.meta.changes === 1;
  } catch (cause) {
    if (cause instanceof Error && cause.message.includes("NOT NULL constraint failed: purchase_claims.claim")) return false;
    throw cause;
  }
}

async function finishPaid(db: D1Database, claim: Claim, method: Payment["method"], outcome: Outcome,
  receipt: string, records: D1PreparedStatement[]) {
  outcome.headers.push([method === "x402" ? "Payment-Response" : "Payment-Receipt", receipt]);
  const update = db.prepare(`UPDATE purchases SET status = 'success', outcome_object = ?, settlement_json = NULL
    WHERE buyer = ? AND request_id = ? AND status = 'settling'`)
    .bind(JSON.stringify(outcome), claim.buyer, claim.id);
  if (await commit(db, update, records)) return deliver(outcome);
  // Concurrent recovery can win the commit. Return the exact receipt it persisted.
  const saved = await db.prepare(`SELECT outcome_object FROM purchases
    WHERE buyer = ? AND request_id = ? AND status = 'success'`).bind(claim.buyer, claim.id).first<string>("outcome_object");
  return saved ? deliver(JSON.parse(saved)) : pending();
}

async function reconcile(params: PurchaseParams, payment: Payment, row: Extract<Purchase, { status: "settling" }>) {
  const { db, config, stage } = params;
  const claim = { buyer: row.buyer, id: row.request_id };
  const { authorization, outcome }: Frozen = JSON.parse(row.settlement_json);
  if (!authorization) return pending();
  const receipt = await checkSettled(config.payments, payment.method, authorization);
  if (!receipt) return pending();
  const records = await stage?.(outcome.body, claim) ?? [];
  return finishPaid(db, claim, payment.method, outcome, receipt, records);
}

export async function purchase(params: PurchaseParams): Promise<Response> {
  const { request, db, run, stage } = params;
  const retry = request.headers.get("Idempotency-Key");
  if (retry !== null && !/^[!-~]{1,256}$/.test(retry)) {
    return error(400, "INVALID_RETRY_KEY", "Use 1 to 256 visible ASCII characters.");
  }
  const identity = await authenticate(params);
  if (identity instanceof Response) return identity;
  const claim = await reserve(params, identity, retry);
  if (claim instanceof Response) return claim;
  const { buyer, id } = claim;
  let release = true;
  try {
    const response = await run();
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", cache);
    if (response.status !== 200) return new Response(response.body, { status: response.status, headers });
    headers.set("X-NanoFetch-Access", identity.method === "api" ? "api-key" : identity.method);
    const body = await response.text();
    const outcome: Outcome = { body, headers: [...headers] };
    const records = await stage?.(body, claim) ?? [];
    if (params.eligible && !params.eligible()) {
      return error(504, "DEADLINE_EXCEEDED", "The observation expired before settlement.");
    }
    const now = Date.now();
    if (identity.method === "api") {
      const update = db.prepare(`UPDATE purchases SET status = 'success', outcome_object = ?, lease_until_ms = NULL
        WHERE buyer = ? AND request_id = ? AND status = 'pending' AND lease_until_ms > ?
        AND EXISTS (SELECT 1 FROM api_keys WHERE key_hash = ? AND revoked = 0)`)
        .bind(JSON.stringify(outcome), buyer, id, now, identity.hash);
      release = !await commit(db, update, records);
      return release ? lost() : deliver(outcome);
    }
    if (identity.expiresAt <= now) return expired();
    const frozen: Frozen = { authorization: identity.authorization, outcome };
    const update = await db.prepare(`UPDATE purchases SET status = 'settling', settlement_json = ?, lease_until_ms = NULL
      WHERE buyer = ? AND request_id = ? AND status = 'pending' AND lease_until_ms > ?`)
      .bind(JSON.stringify(frozen), buyer, id, now).run();
    if (update.meta.changes !== 1) return lost();
    release = false;
    const result = await identity.settle();
    if (result.outcome === "success") {
      return finishPaid(db, claim, identity.method, outcome, result.receipt, records).catch(pending);
    }
    if (result.outcome === "unknown") return pending();
    await db.prepare("DELETE FROM purchases WHERE buyer = ? AND request_id = ? AND status = 'settling'")
      .bind(buyer, id).run();
    return error(402, "PAYMENT_REJECTED", "The facilitator rejected the payment.");
  } finally {
    if (release) await db.prepare("DELETE FROM purchases WHERE buyer = ? AND request_id = ? AND status = 'pending'")
      .bind(buyer, id).run();
  }
}
