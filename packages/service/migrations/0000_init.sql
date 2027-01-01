CREATE TABLE policies (
  scope TEXT NOT NULL,
  policy_hash BLOB NOT NULL CHECK (length(policy_hash) = 32),
  policy_object TEXT NOT NULL,
  PRIMARY KEY (scope, policy_hash)
);

CREATE TABLE sessions (
  scope TEXT NOT NULL,
  key_hash BLOB NOT NULL CHECK (length(key_hash) = 32),
  issued_ms INTEGER NOT NULL CHECK (issued_ms > 0),
  expires_ms INTEGER NOT NULL CHECK (expires_ms > issued_ms),
  session_object TEXT NOT NULL,
  PRIMARY KEY (scope, key_hash)
);

CREATE TABLE observations (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  sharing_group TEXT NOT NULL,
  id BLOB NOT NULL CHECK (length(id) = 32),
  policy_hash BLOB NOT NULL,
  key_hash BLOB NOT NULL,
  started_ms INTEGER NOT NULL CHECK (started_ms > 0),
  observed_ms INTEGER NOT NULL CHECK (observed_ms >= started_ms),
  result_object TEXT NOT NULL,
  result_json TEXT NOT NULL,
  display_value REAL,
  UNIQUE (scope, sharing_group, id),
  FOREIGN KEY (scope, policy_hash) REFERENCES policies(scope, policy_hash),
  FOREIGN KEY (scope, key_hash) REFERENCES sessions(scope, key_hash)
);
CREATE INDEX scoped_history ON observations(scope, sharing_group, policy_hash, observed_ms DESC, id DESC);

CREATE TABLE archive_cursors (
  token TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(32)))),
  terms TEXT NOT NULL,
  snapshot INTEGER NOT NULL,
  observed_ms INTEGER NOT NULL,
  id BLOB NOT NULL CHECK (length(id) = 32),
  UNIQUE (terms, snapshot, id)
);

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY NOT NULL,
  label TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms > 0)
);

CREATE TABLE purchases (
  buyer TEXT NOT NULL,
  request_id TEXT NOT NULL,
  terms TEXT NOT NULL,
  retry_key TEXT,
  payment_id TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'settling', 'success')),
  reserved_ms INTEGER NOT NULL CHECK (reserved_ms > 0),
  lease_until_ms INTEGER,
  settlement_json TEXT,
  outcome_object TEXT,
  PRIMARY KEY (buyer, request_id),
  UNIQUE (buyer, retry_key)
);
CREATE INDEX purchases_quota ON purchases(buyer, reserved_ms);

CREATE TABLE purchase_claims (
  claim TEXT PRIMARY KEY NOT NULL,
  buyer TEXT NOT NULL,
  request_id TEXT NOT NULL,
  FOREIGN KEY (buyer, request_id) REFERENCES purchases(buyer, request_id) ON DELETE CASCADE
);
CREATE INDEX purchase_claims_owner ON purchase_claims(buyer, request_id);

CREATE TABLE jobs (
  scope TEXT NOT NULL,
  job_id TEXT NOT NULL,
  work_key BLOB NOT NULL CHECK (length(work_key) = 32),
  status TEXT NOT NULL,
  waiters TEXT NOT NULL DEFAULT '[]',
  lease_until_ms INTEGER,
  attempt_generation INTEGER NOT NULL DEFAULT 0,
  replica TEXT,
  boot_generation INTEGER,
  session_generation INTEGER,
  key_hash BLOB,
  staged_policy_object TEXT,
  staged_result_object TEXT,
  PRIMARY KEY (scope, job_id),
  FOREIGN KEY (scope, key_hash) REFERENCES sessions(scope, key_hash)
);
CREATE INDEX scoped_jobs ON jobs(scope, work_key, status, lease_until_ms);

CREATE TABLE publications (
  scope TEXT NOT NULL,
  chain TEXT NOT NULL,
  registry TEXT NOT NULL,
  key_hash BLOB NOT NULL,
  status TEXT NOT NULL,
  transaction_id TEXT,
  failure TEXT,
  PRIMARY KEY (scope, chain, registry, key_hash),
  FOREIGN KEY (scope, key_hash) REFERENCES sessions(scope, key_hash)
);

CREATE TABLE paused_feeds (
  policy_hash TEXT PRIMARY KEY NOT NULL
);

CREATE TABLE schedules (
  scope TEXT NOT NULL,
  work_key BLOB NOT NULL CHECK (length(work_key) = 32),
  interval_start_ms INTEGER NOT NULL,
  PRIMARY KEY (scope, work_key)
);
