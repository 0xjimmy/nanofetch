-- Keep the unpinned archive separate. Its records cannot establish trust in a new release.
ALTER TABLE archive_cursors RENAME TO unscoped_archive_cursors;
ALTER TABLE observations RENAME TO unscoped_observations;
ALTER TABLE policies RENAME TO unscoped_policies;
ALTER TABLE sessions RENAME TO unscoped_sessions;
ALTER TABLE jobs RENAME TO unscoped_jobs;
ALTER TABLE publications RENAME TO unscoped_publications;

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

CREATE TABLE schedules (
  scope TEXT NOT NULL,
  work_key BLOB NOT NULL CHECK (length(work_key) = 32),
  interval_start_ms INTEGER NOT NULL,
  PRIMARY KEY (scope, work_key)
);
