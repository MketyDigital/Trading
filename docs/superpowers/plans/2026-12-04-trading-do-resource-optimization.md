# Trading Durable Object resource optimization — 2026-12-04

## Scope and release gates
- Trading only; retain Cloudflare Workers, D1, Durable Objects and the existing PostgreSQL adapter. No storage authority switch, Azure/OCI migration, production deployment, live execution change or synthetic broker traffic.
- User confirms external MTProto listeners only; preserve hosted providers for future use. Existing container recovery query already selects only active cloudflare_container_mtproto sources. Verify live counts before gating or changing alarms.
- Keep broker reconciliation cadence, immediate signal handling, tenant isolation, idempotency, partial fills, cancellation, stop-loss/take-profit, risk gates and recovery. Never resend broker actions to repair state.
- Base main: 89d10bcd9e1a5f5238ecadf553af45424e8ed545.
- Dashboard screenshot suggests 261k requests/day for two workspace instances; namespace attribution, billed requests and per-operation distribution still require live evidence. Target 5–15k/day at current workload, not a hard cap.

## Implementation checkpoint
- [x] Add scheduled-only pending snapshot no-op filter after existing broker identity/environment gates: exact PENDING, positive finite numeric remaining lots, empty fills, finite nonnegative observed timestamp. No state mutation for PENDING in TradeStateStore; partial fills, terminal outcomes, incomplete/suspicious snapshots retain the existing validation path. Management preflight is unchanged. Roll back with PENDING_ORDER_NOOP_FILTER_ENABLED=false. New scan summary counters unchangedPending and snapshotRequests count filtered snapshots and attempted applySnapshot calls (not billing telemetry).
- [x] Add runtime regression tests for no-op, changing/malformed snapshots, identity mismatch and rollback; add production-adapter mock DO-fetch test.
- [x] Restore lastBrokerStatus and lastBrokerSourceVersion in shared D1/PostgreSQL protection candidate query/mapping; existing protection deduplication/backoff code consumes these fields. Add SQLite-backed repository regression coverage.
- [ ] Verify exact-head CI; tests authored, not yet executed locally. Check current deployment revision before any release.
- [ ] Confirm D1 candidate counts and namespace analytics baseline. No production application requests necessary.
- [ ] Design bounded workspace-scoped batching for broker observations and pending transitions with per-leg outcomes, stale observation ordering, retry/failure isolation and no broker resends. Preserve immediate state evidence before any dependent management action; do not indiscriminately buffer mutations.
- [ ] Reduce DO storage amplification with exact-state equality, restart/recovery checks, and active group retrieval improvements. Preserve timestamps used for due ordering and audit; do not use stale cache as authority.
- [ ] Check inactive hosted MTProto runtime gating, deduplicated runtime health probes and watchdog safety; no changes to external listeners.
- [ ] Add low-volume structured aggregate diagnostics for scan outcomes, DO invocations and persistence effects; no IDs/credentials/raw payloads in logs.
- [ ] Reconcile old pending/open records against broker truth; no age-based deletion or closure.
- [ ] Review PostgreSQL observation SL/TP assignment parity separately before any database switch.
- [ ] Verify test suite and controlled post-release monitoring, including actual billable requests/SQL rows written and DEMO regression evidence. No live broker tests or changes to LIVE flags.

## Read-only baseline
Run on the D1 database bound to deployed mkety-copier-engine (checked-in name trading-staging); these queries read D1 only, not DO SQL or broker state.

```sql
SELECT active_authority, authority_epoch, writes_fenced FROM trading_storage_control WHERE singleton_id=1;
SELECT status, COUNT(*) AS total FROM position_legs GROUP BY status;
SELECT COUNT(CASE WHEN l.status='PENDING' AND l.lifecycle_tracking_enabled=1 AND l.broker_order_id IS NOT NULL THEN 1 END) AS pending_candidates,
       COUNT(CASE WHEN l.status='OPEN' AND g.status='OPEN' AND l.broker_position_id IS NOT NULL THEN 1 END) AS open_candidates
FROM position_legs l JOIN position_groups g ON g.id=l.position_group_id;
SELECT COALESCE(last_broker_status,'NEVER_OBSERVED') AS observation_status, COUNT(*) AS total FROM position_legs WHERE status IN ('OPEN','PENDING') GROUP BY last_broker_status;
SELECT provider_type,is_active,COUNT(*) AS total FROM source_connections GROUP BY provider_type,is_active;
SELECT destination_type,status,COALESCE(failure_class,'NONE') AS failure_class,COUNT(*) AS total FROM destination_deliveries WHERE status IN ('PENDING','FAILED','RETRYABLE','UNCERTAIN') OR failure_class='STATE_BINDING_PENDING' GROUP BY destination_type,status,failure_class;
```

Use Cloudflare namespace Metrics/Observability for request, duration, SQL rows read/written and instance counts over the same period. Existing read-only cloudflare-resource-audit workflow can supply aggregate analytics without invoking application endpoints. Do not infer exact billable savings from candidate counts alone.
