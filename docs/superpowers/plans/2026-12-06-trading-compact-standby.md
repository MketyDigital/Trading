# Trading compact standby restoration

Owner requirement: preserve PostgreSQL as a usable standby and allow controlled switching both ways with minimal visible interruption; no permanent operation logs, R2, or historical replay warehouse.

## Verified starting state
D1 epoch 1 is authoritative, measured 49,426,432 bytes after #338. The 3,610,906-entry outbox was retired, not acknowledged. PostgreSQL binding remains intact, but its old baseline is stale and promotion must remain blocked. Dedicated role trading_replica_vpc is deliberately limited to replica DML; it cannot activate PostgreSQL or write its reverse journal. Existing switch helper requires quiescence and parity evidence, not merely a configured URL.

## Target design
Use a coalesced pending identity queue, one row per domain key, with a fresh change token for each mutation. No serialized mutation payloads, no completed history. Capture all current state including direct SQL retention and FK cascades. Target reads latest row or deletion, applies in FK-safe order transactionally; only acknowledge exact committed token under the same active epoch. Serialize target apply to prevent stale/out-of-order commits. When target unavailable, keys coalesce rather than growing with repeated observations. No diagnostic operation_journal replication.

## Release gates (not yet completed)
1. Validate D1 and PostgreSQL capture DDL and schema parity on isolated databases. Install capture explicitly, not on code deploy; verify all write paths including cleanup.
2. Baseline only Trading's current tables using keyset batches, preserving primary IDs, exact credentials ciphertext and dependency ordering; verify target role, schema and source identities. Reconcile target-only rows without touching shared schemas. Snapshot plus dirty-key catch-up must be verified under a short final ingress/consumer drain and authority fence. D1 remains primary.
3. Implement bounded bidirectional transfer, target transaction serialization, CAS acknowledgement, failure handling, observed freshness and promotion eligibility. Do not remove existing retirement protection until proven parity and new switch gate are installed. The old replay runtime must not be reenabled.
4. Provision a Trading-only active runtime role with required scoped DML, distinct from restricted replica and promotion control role. Never broaden mksaas application grants. Validate both directions and safe old/new epoch transitions.
5. Rehearse D1->PG->D1 on isolated representative data with buffered signals, pending orders, uncertain broker dispatch, active trades, credentials, portal sessions and recovery. Measure RPO/RTO, fail closed on lag or unproven authority, keep routes/domains unchanged. No promise of zero downtime until measured.

The candidate capture code is foundation only. No production migrations, authority changes or restored standby readiness are claimed.

## December 7 verified progress and planned-switch admission
- Production online parity 47791266796: 28 tables, 38,078 rows, success; no mismatches. #344 reverse compact consumer deployed. #345 private preparation 47793903737 verified scoped reverse queue RLS and cleanup. #346 guarded handoff passed isolated PostgreSQL/SQLite tests; no production switch.
- Planned-switch admission mode blocks HTTP business routes and direct trade-state mutations, defers queue work, skips broker/recovery crons while allowing compact sync. Existing authenticated internal native-source intake remains able to enqueue. Default OFF. Ordinary deployments must match persisted authority and live binding and refuse to unpause or switch the active backend. No additional steady-state reads/writes.
- Critical limits: admission mode is not proof that older in-flight invocations have drained. Before enabling a real switch, pause actual Cloudflare consumer delivery (retry fallback consumes finite attempts), verify propagation, establish all ingress retry/buffering contracts, drain old requests and DO operations, reconcile unresolved broker delivery/lease and binding states, verify parity under quiescence, coordinate guarded deployment with the new epoch while paused, verify health and resume. Do not use boolean evidence as a substitute for actual checks. Existing direct external sources returning 503 require source-specific recovery verification. No automatic outage failover: D1 control and handoff marker still required for safe planned switching.
