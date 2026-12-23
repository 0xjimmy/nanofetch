CREATE TABLE policies (
  policy_hash BLOB PRIMARY KEY NOT NULL CHECK (length(policy_hash) = 32),
  policy_object TEXT NOT NULL
);
CREATE TABLE sessions (
  key_hash BLOB PRIMARY KEY NOT NULL CHECK (length(key_hash) = 32),
  issued_ms INTEGER NOT NULL CHECK (issued_ms > 0),
  expires_ms INTEGER NOT NULL CHECK (expires_ms > issued_ms),
  session_object TEXT NOT NULL
);
CREATE TABLE observations (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id BLOB NOT NULL UNIQUE CHECK (length(id) = 32),
  policy_hash BLOB NOT NULL REFERENCES policies(policy_hash),
  key_hash BLOB NOT NULL REFERENCES sessions(key_hash),
  started_ms INTEGER NOT NULL CHECK (started_ms > 0),
  observed_ms INTEGER NOT NULL CHECK (observed_ms >= started_ms),
  result_object TEXT NOT NULL
);
CREATE INDEX history ON observations(policy_hash, observed_ms DESC, id DESC);

CREATE TABLE purchases (
  buyer TEXT NOT NULL,
  request_id TEXT NOT NULL,
  terms TEXT NOT NULL,
  retry_key TEXT,
  payment_id TEXT UNIQUE,
  status TEXT NOT NULL,
  outcome_object TEXT,
  PRIMARY KEY (buyer, request_id),
  UNIQUE (buyer, retry_key)
);

CREATE TABLE jobs (
  job_id TEXT PRIMARY KEY NOT NULL,
  work_key BLOB NOT NULL CHECK (length(work_key) = 32),
  status TEXT NOT NULL,
  waiters TEXT NOT NULL DEFAULT '[]',
  lease_until_ms INTEGER,
  attempt_generation INTEGER NOT NULL DEFAULT 0,
  replica TEXT,
  boot_generation INTEGER,
  session_generation INTEGER,
  key_hash BLOB REFERENCES sessions(key_hash),
  staged_policy_object TEXT,
  staged_result_object TEXT
);
CREATE INDEX pending_jobs ON jobs(work_key, status, lease_until_ms);

CREATE TABLE publications (
  chain TEXT NOT NULL,
  registry TEXT NOT NULL,
  key_hash BLOB NOT NULL REFERENCES sessions(key_hash),
  status TEXT NOT NULL,
  transaction_id TEXT,
  failure TEXT,
  PRIMARY KEY (chain, registry, key_hash)
);
