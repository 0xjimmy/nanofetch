-- Operators close the observation ingress and drain outstanding work before applying this migration.
CREATE TABLE cutover_guard (active_jobs INTEGER CHECK (active_jobs = 0));
INSERT INTO cutover_guard SELECT count(*) FROM jobs WHERE status IN ('accepted','queued','running') AND evidence_kind <> 'zk-nitro-v3';
DROP TABLE cutover_guard;
DROP TABLE IF EXISTS prover_cache;

ALTER TABLE observations ADD COLUMN quota_key_hash TEXT;

CREATE TRIGGER consume_observation_quota
AFTER INSERT ON observations WHEN NEW.quota_key_hash IS NOT NULL
BEGIN
  UPDATE api_keys SET quota_used = quota_used + 1 WHERE key_hash = NEW.quota_key_hash;
END;
