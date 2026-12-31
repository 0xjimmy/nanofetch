import type { D1Database, R2Bucket } from "worker-types";
import {
  GNARK, abiSignature, hashRequest, parseStrictJson, canonicalJson, decodeAbi, hashPolicy, parseObservation, parsePolicy, parseSession, type Hash, type SessionRecord,
  type ObservationResult, type Policy, type TrackedFeed,
} from "@nanofetch/sdk";
import { catalog, catalogFeeds } from "../catalog";
import { feedScale } from "../feed-meta";
import { concatHex, hexToBytes, keccak256, sha256, stringToHex, toHex } from "viem";
import type { GatewayConfig, PoolConfig } from "./config.ts";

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
  return hexToBytes(hash);
}

function tagged(tag: string, ...fields: Hash[]) {
  return sha256(concatHex([stringToHex("nanofetch:" + tag + ":v1"), ...fields]));
}

export async function feedId(deploymentId: Hash, policy: Policy) {
  const [policyHash, requestHash] = await Promise.all([hashPolicy(policy), hashRequest(policy.transport)]);
  const schemaHash = keccak256(stringToHex(abiSignature(policy.program.outputs)));
  return tagged("feed", deploymentId, tagged("spec", schemaHash, policyHash, requestHash));
}

export async function workKey(pool: PoolConfig, policy: Policy) {
  const feed = await feedId(pool.deploymentId, policy);
  return bytes(tagged("work", feed, pool.manifestDigest, tagged("scope", stringToHex(pool.sharingGroup))));
}

export function observationId(feed: Hash, item: ObservationResult) {
  return bytes(tagged("observation", feed, item.keyHash, toHex(item.startedAtMs, { size: 8 }),
    toHex(item.observedAtMs, { size: 8 }), keccak256(item.payload)));
}

export function archiveScope({ deployment, pool }: GatewayConfig) {
  return sha256(stringToHex(canonicalJson([deployment, pool?.deploymentId ?? null, pool?.manifestDigest ?? null])));
}

type Claim = { buyer: string; id: string };
type Row = { result_json: string };
function result(row: Row) {
  return parseObservation(JSON.parse(row.result_json));
}

export async function createArchive(db: D1Database, bucket: R2Bucket, config: GatewayConfig) {
  const scope = archiveScope(config);
  const group = config.pool?.sharingGroup ?? "";
  const directory = await catalogFeeds();
  const curated = new Map(directory.map((feed, i) => [feed.policyHash, { feed, policy: catalog[i]!.policy }]));

  async function policy(hash: Hash) {
    const entry = curated.get(hash);
    if (entry) return entry.policy;
    const key = await db.prepare("SELECT policy_object FROM policies WHERE scope = ? AND policy_hash = ?")
      .bind(scope, bytes(hash)).first<string>("policy_object");
    if (!key) return;
    const object = await bucket.get(key);
    if (!object) throw new Error("Missing archived policy.");
    const stored = parsePolicy(await object.text());
    if (await hashPolicy(stored) !== hash) throw new Error("Archived policy hash mismatch.");
    return stored;
  }

  async function session(keyHash: Hash) {
    const key = await db.prepare("SELECT session_object FROM sessions WHERE scope = ? AND key_hash = ?")
      .bind(scope, bytes(keyHash)).first<string>("session_object");
    if (!key) return;
    const object = await bucket.get(key);
    if (!object) throw new Error("Missing archived session.");
    const body = await object.text();
    const stored = parseSession(parseStrictJson(body));
    if (key !== objectKey("sessions", body) || (config.pool && stored.deploymentId !== config.pool.deploymentId) ||
        stored.keyHash !== keyHash) throw new Error("Archived session key mismatch.");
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

  function objectKey(kind: string, body: string) {
    return `${scope}/${kind}/${sha256(stringToHex(body)).slice(2)}.json`;
  }

  async function put(kind: string, value: unknown) {
    const body = canonicalJson(value);
    const key = objectKey(kind, body);
    const written = await bucket.put(key, body, { onlyIf: { etagDoesNotMatch: "*" } });
    if (!written && await (await bucket.get(key))?.text() !== body) {
      throw new Error("Conflicting archive object.");
    }
    return key;
  }

  async function sessionInsert(signer: SessionRecord) {
    if (!(signer.registrationProofs?.[GNARK] ?? signer.registrationProof) || (config.pool && signer.deploymentId !== config.pool.deploymentId)) {
      throw new Error("Missing proof or wrong deployment.");
    }
    const key = await put("sessions", signer);
    return db.prepare(`INSERT INTO sessions (scope, key_hash, issued_ms, expires_ms, session_object)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(scope, key_hash) DO UPDATE SET session_object = NULL
      WHERE session_object <> excluded.session_object OR issued_ms <> excluded.issued_ms OR expires_ms <> excluded.expires_ms`)
      .bind(scope, bytes(signer.keyHash), signer.issuedAtMs, signer.expiresAtMs, key);
  }

  async function saveSession(signer: SessionRecord) {
    await (await sessionInsert(parseSession(signer))).run();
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
    const id = observationId(await feedId(signer.deploymentId, policy), item);
    const [policyKey, sessionStatement, resultKey] = await Promise.all([
      put("policies", policy), sessionInsert(signer), put("observations", item),
    ]);
    // On a conflict the NOT NULL constraint aborts the batch if the content digest differs.
    const committed = claim
      ? "EXISTS (SELECT 1 FROM purchases WHERE buyer = ? AND request_id = ? AND status = 'success')" : "1";
    const params = claim ? [claim.buyer, claim.id] : [];
    return [
      db.prepare(`INSERT INTO policies (scope, policy_hash, policy_object) SELECT ?, ?, ? WHERE ${committed}
        ON CONFLICT(scope, policy_hash) DO UPDATE SET policy_object = NULL
        WHERE policy_object <> excluded.policy_object`).bind(scope, bytes(hash), policyKey, ...params),
      sessionStatement,
      db.prepare(`INSERT INTO observations
        (scope, sharing_group, id, policy_hash, key_hash, started_ms, observed_ms, result_object, result_json, display_value)
        SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10
        WHERE ${committed} AND NOT EXISTS (SELECT 1 FROM observations
          WHERE scope = ?1 AND sharing_group = ?2 AND id = ?3 AND result_object = ?8 AND result_json = ?9)`)
        .bind(scope, group, id, bytes(hash), bytes(keyHash), startedAtMs, observedAtMs, resultKey, canonicalJson(item), value, ...params),
    ];
  }

  async function save(hash: Hash, policy: Policy, observation: ObservationResult, record: SessionRecord, claim?: Claim) {
    await db.batch(await stage(hash, policy, observation, record, claim));
  }

  function newest(hash: Hash, limit: number) {
    return db.prepare(`SELECT result_json FROM observations WHERE scope = ? AND sharing_group = ? AND policy_hash = ?
      ORDER BY observed_ms DESC, id DESC LIMIT ?`).bind(scope, group, bytes(hash), limit);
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
      FROM observations WHERE scope = ?5 AND sharing_group = ?6 AND policy_hash = ?2 AND observed_ms >= ?3 AND observed_ms < ?4 AND display_value IS NOT NULL
    ), prices AS (
      SELECT time, value, first_value(value) OVER frame AS opening, last_value(value) OVER frame AS closing
      FROM samples WINDOW frame AS (PARTITION BY time ORDER BY observed_ms, id
        ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
    ) SELECT time, opening AS open, max(value) AS high, min(value) AS low, closing AS close
      FROM prices GROUP BY time ORDER BY time`).bind(bucket, bytes(feed.policyHash), from, to, scope, group).all<Candle>();
    return rows.results;
  }

  async function history({ route, policyHash, from, to, limit, cursor }: PageRequest) {
    if (route === "public" && !tracked.has(policyHash)) return;
    if (limit < 1 || limit > 100 || !Number.isInteger(limit) || from >= to) return;
    const terms = JSON.stringify([scope, group, route, policyHash, from, to, limit]);
    const page = cursor === null
      ? await db.prepare("SELECT coalesce(max(seq), 0) AS snapshot, NULL AS id FROM observations WHERE scope = ? AND sharing_group = ?").bind(scope, group).first<{ snapshot: number; id: null }>()
      : await db.prepare("SELECT snapshot, observed_ms, id FROM archive_cursors WHERE token = ? AND terms = ?")
        .bind(cursor, terms).first<{ snapshot: number; observed_ms: number; id: number[] }>();
    if (!page) return;
    const after = page.id ? [page.observed_ms, new Uint8Array(page.id)] : [];
    const { results } = await db.prepare(`SELECT id, observed_ms, result_json FROM observations
      WHERE scope = ? AND sharing_group = ? AND policy_hash = ? AND seq <= ? AND observed_ms >= ? AND observed_ms < ?
      ${after.length ? "AND (observed_ms, id) < (?, ?)" : ""}
      ORDER BY observed_ms DESC, id DESC LIMIT ?`)
      .bind(scope, group, bytes(policyHash), page.snapshot, from, to, ...after, limit + 1)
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
    feeds, policy, session, saveSession, stage, save, summaries, series, history,
    async latest(hash: Hash) {
      const row = await newest(hash, 1).first<Row>();
      return row ? result(row) : undefined;
    },
    async recent(hash: Hash) {
      return (await newest(hash, 48).all<Row>()).results.map(result);
    },
  };
}
