-- Archive maintenance metadata only; no changes to trading domain or authority.
CREATE TABLE IF NOT EXISTS trading_archive_manifests (
 object_key TEXT PRIMARY KEY,
 authority_epoch INTEGER NOT NULL,
 first_sequence INTEGER NOT NULL,
 last_sequence INTEGER NOT NULL,
 manifest_json TEXT NOT NULL CHECK(json_valid(manifest_json)),
 verified_at TEXT NOT NULL,
 UNIQUE(authority_epoch,first_sequence,last_sequence),
 CHECK(first_sequence>0 AND last_sequence>=first_sequence)
);
CREATE TABLE IF NOT EXISTS trading_archive_daily_budget (
 utc_day TEXT PRIMARY KEY,
 attempts INTEGER NOT NULL CHECK(attempts BETWEEN 0 AND 100)
);
