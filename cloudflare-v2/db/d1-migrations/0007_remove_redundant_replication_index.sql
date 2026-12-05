-- The composite primary key already covers ordered replication reads.
-- Keep its autoindex and the separate unique idempotency index.
DROP INDEX IF EXISTS idx_trading_replication_journal_pending;
