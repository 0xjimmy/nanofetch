-- NanoFetch Service Gateway schema (Cloudflare D1 / SQLite)
-- Stores lightweight metadata & state timelines; large opaque proof blobs live in R2.

CREATE TABLE IF NOT EXISTS api_keys (
  key_hash TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  quota_limit INTEGER NOT NULL,
  quota_used INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  job_id TEXT PRIMARY KEY,
  feed_name TEXT,
  policy_hash TEXT,
  evidence_kind TEXT NOT NULL,
  auth_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  steps_json TEXT NOT NULL,
  observation_id TEXT,
  error_json TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs (created_at_ms DESC);

CREATE TABLE IF NOT EXISTS observations (
  observation_id TEXT PRIMARY KEY,
  feed_name TEXT,
  feed_id TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  ca_bundle_hash TEXT NOT NULL,
  observed_at_ms INTEGER NOT NULL,
  source_timestamp_ms INTEGER,
  evidence_kind TEXT NOT NULL,
  profile_id TEXT,
  protocol_version INTEGER NOT NULL,
  decoded_json TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  receipt_json TEXT,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_obs_feed_time ON observations (feed_name, observed_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_obs_policy_req_time ON observations (policy_hash, request_hash, observed_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_obs_created ON observations (created_at_ms DESC);

CREATE TABLE IF NOT EXISTS purchases (
  purchase_id TEXT PRIMARY KEY,
  payer TEXT,
  protocol TEXT NOT NULL,
  amount TEXT NOT NULL,
  asset TEXT,
  tx_hash TEXT,
  receipt_json TEXT,
  observation_id TEXT,
  status TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS prover_cache (
  profile_id TEXT NOT NULL,
  cache_key TEXT NOT NULL,
  valid_until_ms INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  meta_json TEXT NOT NULL,
  PRIMARY KEY (profile_id, cache_key)
);

CREATE INDEX IF NOT EXISTS idx_cache_expiry ON prover_cache (valid_until_ms);
