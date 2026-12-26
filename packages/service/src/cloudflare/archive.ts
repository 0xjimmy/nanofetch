import type { D1Database, R2Bucket } from "worker-types";
import {
  canonicalJson, decodeAbi, hashPolicy, parseObservation, parsePolicy, parseSession, type Hash, type SessionRecord,
  type ObservationResult, type Policy, type TrackedFeed,
} from "@nanofetch/sdk";
import { catalog, catalogFeeds } from "../catalog";
import { feedScale } from "../feed-meta";
import type { GatewayConfig } from "./config.ts";

export interface PageRequest {
  route: "public" | "paid";
  policyHash: Hash;
  from: number;
  to: number;
  limit: number;
  cursor: string | null;
}

function bytes(hash: Hash) {
  if (!/^0x[0-9a-f]{64}$/.test(hash)) throw new Error("Invalid archive hash.");
  return Uint8Array.fromHex(hash.slice(2));
}

const utf8 = new TextEncoder();

async function digest(data: Uint8Array<ArrayBuffer>) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

export function workKey(deployment: string, policyHash: Hash) {
  return digest(new Uint8Array([...utf8.encode("nanofetch:work:v1" + deployment), ...bytes(policyHash)]));
}

async function observationId(hash: Hash, item: ObservationResult) {
  const times = new DataView(new ArrayBuffer(16));
  times.setBigUint64(0, BigInt(item.startedAtMs));
  times.setBigUint64(8, BigInt(item.observedAtMs));
  const payloadHash = await digest(Uint8Array.fromHex(item.payload.slice(2)));
  return digest(new Uint8Array([
    ...utf8.encode("nanofetch:observation:v1"), ...bytes(hash), ...bytes(item.keyHash),
    ...new Uint8Array(times.buffer), ...payloadHash,
  ]));
}

type Claim = { buyer: string; id: string };
type Row = { result_json: string };
function result(row: Row) {
  return parseObservation(JSON.parse(row.result_json));
}

export async function createArchive(db: D1Database, bucket: R2Bucket, config: GatewayConfig) {
  const directory = await catalogFeeds();
  const curated = new Map(directory.map((feed, i) => [feed.policyHash, { feed, policy: catalog[i]!.policy }]));

  async function policy(hash: Hash) {
    const entry = curated.get(hash);
    if (entry) return entry.policy;
    const key = await db.prepare("SELECT policy_object FROM policies WHERE policy_hash = ?")
      .bind(bytes(hash)).first<string>("policy_object");
    if (!key) return;
    const object = await bucket.get(key);
    if (!object) throw new Error("Missing archived policy.");
    const stored = parsePolicy(await object.text());
    if (await hashPolicy(stored) !== hash) throw new Error("Archived policy hash mismatch.");
    return stored;
  }

  async function session(keyHash: Hash) {
    const key = await db.prepare("SELECT session_object FROM sessions WHERE key_hash = ?")
      .bind(bytes(keyHash)).first<string>("session_object");
    if (!key) return;
    const object = await bucket.get(key);
    if (!object) throw new Error("Missing archived session.");
    const stored = parseSession(await object.json());
    if (stored.keyHash !== keyHash) throw new Error("Archived session key mismatch.");
    return stored;
  }

  async function resolveFeed({ policyHash, intervalSeconds }: GatewayConfig["tracked"][number]): Promise<TrackedFeed | undefined> {
    const entry = curated.get(policyHash);
    if (entry) return { ...entry.feed, intervalSeconds: intervalSeconds ?? entry.feed.intervalSeconds };
    const stored = await policy(policyHash);
    if (!stored) return;
    const source = new URL(stored.transport.url).hostname;
    const schema = stored.program.outputs.map(({ name, type }) => ({ name, type }));
    return {
      policyHash, source, schema, category: "Other", label: source + " · " + schema.map(field => field.name).join(", "),
      intervalSeconds: intervalSeconds ?? config.maxLiveAgeSeconds,
    };
  }

  const feeds = config.tracked.length
    ? (await Promise.all(config.tracked.map(resolveFeed))).filter(feed => feed !== undefined)
    : directory;
  const tracked = new Set(feeds.map(feed => feed.policyHash));

  async function put(kind: string, value: unknown) {
    const body = canonicalJson(value);
    const key = `${config.deployment}/${kind}/${(await digest(utf8.encode(body))).toHex()}.json`;
    const written = await bucket.put(key, body, { onlyIf: { etagDoesNotMatch: "*" } });
    if (!written && await (await bucket.get(key))?.text() !== body) {
      throw new Error("Conflicting archive object.");
    }
    return key;
  }

  async function stage(hash: Hash, policy: Policy, observation: ObservationResult,
    record: SessionRecord, claim?: Claim) {
    const item = parseObservation(observation);
    const signer = parseSession(record);
    if (await hashPolicy(policy) !== hash || item.keyHash !== signer.keyHash) {
      throw new Error("Observation policy or key mismatch.");
    }
    const fields = policy.program.outputs;
    const decoded = decodeAbi(fields, item.payload);
    const numeric = fields.length === 1 ? decoded[fields[0]!.name] : undefined;
    const category = curated.get(hash)?.feed.category ?? "Other";
    const value = typeof numeric === "bigint" ? Number(numeric) / feedScale(category) : null;
    const { keyHash, startedAtMs, observedAtMs } = item;
    const id = await observationId(hash, item);
    const [policyKey, sessionKey, resultKey] = await Promise.all([
      put("policies", policy), put("sessions", signer), put("observations", item),
    ]);
    // On a conflict the NOT NULL constraint aborts the batch if the content digest differs.
    const committed = claim
      ? "EXISTS (SELECT 1 FROM purchases WHERE buyer = ? AND request_id = ? AND status = 'success')" : "1";
    const params = claim ? [claim.buyer, claim.id] : [];
    return [
      db.prepare(`INSERT INTO policies (policy_hash, policy_object) SELECT ?, ? WHERE ${committed}
        ON CONFLICT(policy_hash) DO UPDATE SET policy_object = NULL
        WHERE policy_object <> excluded.policy_object`).bind(bytes(hash), policyKey, ...params),
      db.prepare(`INSERT INTO sessions (key_hash, issued_ms, expires_ms, session_object) SELECT ?, ?, ?, ? WHERE ${committed}
        ON CONFLICT(key_hash) DO UPDATE SET session_object = NULL
        WHERE session_object <> excluded.session_object`)
        .bind(bytes(keyHash), signer.issuedAtMs, signer.expiresAtMs, sessionKey, ...params),
      db.prepare(`INSERT INTO observations
        (id, policy_hash, key_hash, started_ms, observed_ms, result_object, result_json, display_value)
        SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
        WHERE ${committed} AND NOT EXISTS (SELECT 1 FROM observations
          WHERE id = ?1 AND result_object = ?6 AND result_json = ?7)`)
        .bind(id, bytes(hash), bytes(keyHash), startedAtMs, observedAtMs, resultKey, canonicalJson(item), value, ...params),
    ];
  }

  async function save(hash: Hash, policy: Policy, observation: ObservationResult, record: SessionRecord, claim?: Claim) {
    await db.batch(await stage(hash, policy, observation, record, claim));
  }

  function newest(hash: Hash, limit: number) {
    return db.prepare(`SELECT result_json FROM observations WHERE policy_hash = ?
      ORDER BY observed_ms DESC, id DESC LIMIT ?`).bind(bytes(hash), limit);
  }

  async function summaries() {
    if (!feeds.length) return [];
    const pages = await db.batch<Row>(feeds.map(feed => newest(feed.policyHash, 48)));
    return feeds.map((feed, i) => ({ feed, items: pages[i]!.results.map(result) }));
  }

  async function series(feed: TrackedFeed, from: number, to: number, bucket: number) {
    type Candle = { time: number; open: number; high: number; low: number; close: number };
    const rows = await db.prepare(`WITH samples AS (
      SELECT observed_ms - (observed_ms % ?1) AS time, observed_ms, id, display_value AS value
      FROM observations WHERE policy_hash = ?2 AND observed_ms >= ?3 AND observed_ms < ?4 AND display_value IS NOT NULL
    ), prices AS (
      SELECT time, value, first_value(value) OVER frame AS opening, last_value(value) OVER frame AS closing
      FROM samples WINDOW frame AS (PARTITION BY time ORDER BY observed_ms, id
        ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
    ) SELECT time, opening AS open, max(value) AS high, min(value) AS low, closing AS close
      FROM prices GROUP BY time ORDER BY time`).bind(bucket, bytes(feed.policyHash), from, to).all<Candle>();
    return rows.results;
  }

  async function history({ route, policyHash, from, to, limit, cursor }: PageRequest) {
    if (route === "public" && !tracked.has(policyHash)) return;
    if (limit < 1 || limit > 100 || !Number.isInteger(limit) || from >= to) return;
    const terms = JSON.stringify([route, policyHash, from, to, limit]);
    const page = cursor === null
      ? await db.prepare("SELECT coalesce(max(seq), 0) AS snapshot, NULL AS id FROM observations").first<{ snapshot: number; id: null }>()
      : await db.prepare("SELECT snapshot, observed_ms, id FROM archive_cursors WHERE token = ? AND terms = ?")
        .bind(cursor, terms).first<{ snapshot: number; observed_ms: number; id: number[] }>();
    if (!page) return;
    const after = page.id ? [page.observed_ms, new Uint8Array(page.id)] : [];
    const { results } = await db.prepare(`SELECT id, observed_ms, result_json FROM observations
      WHERE policy_hash = ? AND seq <= ? AND observed_ms >= ? AND observed_ms < ?
      ${after.length ? "AND (observed_ms, id) < (?, ?)" : ""}
      ORDER BY observed_ms DESC, id DESC LIMIT ?`)
      .bind(bytes(policyHash), page.snapshot, from, to, ...after, limit + 1)
      .all<Row & { id: number[]; observed_ms: number }>();
    let nextCursor = null;
    if (results.length > limit) {
      const last = results[limit - 1]!;
      nextCursor = await db.prepare(`INSERT INTO archive_cursors (terms, snapshot, observed_ms, id)
        VALUES (?, ?, ?, ?) ON CONFLICT(terms, snapshot, id) DO UPDATE SET token = token RETURNING token`)
        .bind(terms, page.snapshot, last.observed_ms, new Uint8Array(last.id)).first<string>("token");
    }
    return { items: results.slice(0, limit).map(result), nextCursor };
  }

  return {
    feeds, policy, session, stage, save, summaries, series, history,
    async latest(hash: Hash) {
      const row = await newest(hash, 1).first<Row>();
      return row ? result(row) : undefined;
    },
    async recent(hash: Hash) {
      return (await newest(hash, 48).all<Row>()).results.map(result);
    },
  };
}
