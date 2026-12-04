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


## Production baseline received 2026-12-04
Owner ran aggregate D1 SELECT queries; active authority D1, epoch 1, unfenced. 3,525 legs: 2,003 FAILED, 678 CLOSED, 602 OPEN, 140 PLANNED, 56 SUPERSEDED, 25 PENDING, 17 CANCELLED, 4 SKIPPED. Eligible open monitoring candidates 597; pending candidates 25. Of 597 open candidates, 527 are at least seven days old, including 221 over 30 days; 19 pending candidates over 30 days. Across all 627 OPEN/PENDING legs: 585 ACTIVITY_CONFIRMED, 24 NEVER_OBSERVED, 7 UNRESOLVED, 5 TP_CONFIRMED, 5 FAILED, 1 CANCELLED. These are not proof of full broker closure or stale status. Two active external MTProto and one active Telegram Bot API; zero configured hosted sources in the returned inventory. Four MT5 PENDING deliveries and two RETRYABLE deliveries; no reported STATE_BINDING_PENDING; 2,746 TERMINAL failures. Never delete/close/cancel based on age or these aggregates.

## Second implementation checkpoint
- Initial exact-head CI for 6bc5d662e55c7ba3bb91016857c564a6b93acdfd passed (run 47320181420).
- [x] PostgreSQL observation SQL now updates explicitly supplied stop_loss/take_profit including null; omitted fields remain unchanged, existing authority checks and replication journal preserved. New mock-transaction regression coverage. Intermediate CI run 47325676894 caught missing dollar-prefixed SQL placeholders; corrected in 5934d7df38c05be163485842d2a239ee128333c6; final CI still required. No real PostgreSQL cutover or live DB verification performed.
- [x] Avoid identical local DO group writes and identical hydration writes; retain missing-state restore and differing-state repair. Existing timestamp semantics unchanged. Tests use memory storage.
- [x] Bounded authenticated batch endpoint (1–50 items) validates exact workspace, group, account, leg and broker position; applies existing monotonic observation method sequentially and returns per-item outcomes. Caller coalesces concurrent awaited observations per workspace, default max 10 items and 5ms window, uses legacy single request for singleton, no immediate resend after ambiguous transport failure. Opt-in BROKER_OBSERVATION_BATCH_ENABLED=true; leave off until exact-head review/CI and controlled rollout.
- [x] Aggregate scan logs opt-in TRADING_DO_SCAN_DIAGNOSTICS_ENABLED=true; no IDs/raw payloads; at most one summary per enabled scan path. Counters are attempted calls rather than billed requests.
- [x] Hosted MTProto current source inventory confirms no configured hosted sources; existing active-provider predicate already prevents container DO calls for external sources. No hosted feature or alarm removal; stale alarm absence not independently verified.
- [ ] Final CI including production mock batch test. No deployment or main merge.
- [ ] Root-cause lifecycle repair: ACTIVITY_CONFIRMED can be full or partial. Stable event reservation can return an existing event; managementAuditGroup records event history before execution, and duplicate correlation can subsequently suppress management while the leg remains OPEN. Need exact reason / delivery evidence and broker truth. Preserve follower propagation and durable repair obligations; no blind status update, blanket duplicate suppression, or broker resend. Separate full and cumulative partial activity, distinguish source-state repair from follower execution, and test failure/replay and concurrent lifecycle changes before enabling any correction.
- [ ] Remaining storage amplification: active group scans across retained historical records and full group writes for timestamp-only observation; design with authoritative-state consistency and restart coverage rather than unverified cache/index replacement. Measure real impact of conservative batching first.

### Additional aggregate D1 baseline
```sql
SELECT status, COALESCE(last_broker_source_version,'UNKNOWN') AS reason, COUNT(*) AS legs
FROM position_legs WHERE status IN ('OPEN','PENDING')
AND last_broker_status IN ('ACTIVITY_CONFIRMED','TP_CONFIRMED','CANCELLED')
GROUP BY status, reason ORDER BY legs DESC;

SELECT e.processing_status, COALESCE(d.status,'NO_DELIVERY') AS delivery_status,
COALESCE(d.failure_class,'NONE') AS failure_class, COUNT(DISTINCT e.id) AS events
FROM trading_events e LEFT JOIN destination_deliveries d ON d.trading_event_id=e.id AND d.workspace_id=e.workspace_id
WHERE json_valid(e.structured_payload) AND json_extract(e.structured_payload,'$.kind')='BROKER_POSITION_ACTIVITY'
GROUP BY e.processing_status, delivery_status, failure_class ORDER BY events DESC;
```
Read-only queries; counts are not proof of per-leg broker state. One event may appear in several delivery categories.


## Third checkpoint — broker activity lifecycle evidence
Owner returned the additional read-only aggregates: OPEN STOP_LOSS 497, OPEN MANUAL 90, OPEN UNKNOWN 5, PENDING UNKNOWN 1. Distinct activity-event categories: FAILED/TERMINAL 744, SUCCEEDED 46, NO_DELIVERY 9, PENDING 2 (categories can overlap). Non-partial activity classification indicates a historical full closure (isOpen=false, closedLots approximately initialLots); fresh broker truth and identity remain mandatory before correction.
- Exact-head CI for 1f652852b64378b5aaf1d24ec517f40996e32e15 passed (run 47326174097).
- Root issue: activity event constructs CLOSE or cumulative CLOSE_PARTIAL from broker history, then calls the generic management pipeline. Broker identity is used in correlation, but buildManagementActions CLOSE/CLOSE_PARTIAL expands over eligible group legs without narrowing to the observed brokerPositionId. The observed position is already closed for full activity; reissuing CLOSE is not state reconciliation. Do not send these historical activities back through broker execution or bulk-update stale records.
- [x] Introduced exact-leg state-only closure reconciliation primitive in TradeStateStore; no production caller or route yet. Requires workspace/account/position/leg match, unique position binding within group, explicit closed position, finite positive initial/closed/deal volumes, exact total and unique deal identities, newer observation and non-conflicting local state. Only selected OPEN leg becomes CLOSED, lots/remaining become zero, sibling state retained, group status recomputed, historical executed volume retained, durable save through existing authority adapter. Regression tests cover idempotent replay/restart and refusal of uncertain/stale/partial/mismatched evidence.
- [ ] Before wiring: require fresh broker-account/environment authentication at caller, verify account-wide duplicate/shared position binding and in-flight execution guard, decide independent follower/notification obligation handling and historical terminal delivery preservation, protect against stale concurrent saves and test D1/PG round trip. No route, runtime flag, deployment or production state mutation at this checkpoint.
- [ ] Cumulative partial activity must reconcile absolute remaining volume, not repeatedly close the cumulative fraction. Keep separate from full closure repair.
- [ ] Inspect exact failure codes and account/platform distribution via aggregate read-only D1 queries; compare namespace metrics after controlled rollout.


## Fourth checkpoint — exact management, MT5 and guarded historical reconciliation

Production aggregate evidence supplied by owner: all 1,679 failed broker-activity delivery rows were MT5_CONNECTOR_REJECTED; 602 distinct open broker positions / 602 open bindings / zero shared / max one. Generic rejection code is not proof of missing position for every historic failure. Preserve all historical deliveries; no resends, deletion, live D1 SQL mutation or broker execution in development.

### Implemented on isolated branch
- Explicit CLOSE/CLOSE_ALL/CLOSE_PARTIAL/CANCEL_PENDING identities narrow actions to exactly one matching broker-bound leg and correct account; missing or ambiguous targets fail closed; generic unscoped management and TP logical-target logic preserved. Explicit identities cannot fall back to unbound planned legs.
- MT5 rejected full close (known missing/closed position reason only) can reconcile through authenticated existing close-history reader when complete position/account/server/environment/deal/volume proof agrees. No resend; uncertainty preserves failure. Not a blanket success rule for partial closes or protection modifications.
- State-only full and absolute cumulative partial closure reconciliation: exact position/leg/account/workspace, full/partial evidence, unique deals and matching total, monotonic observation and no quantity increase; preserves siblings, original executed quantity, durable audit evidence, authority fencing and existing group outbox. The maintenance route loads authoritative state, serializes overlapping repair calls, rejects old evidence and non-exit MT5 deals.
- Maintenance eligibility rechecks authoritative account identity, account-wide active binding uniqueness, all three persisted runtime controls disabled, absence of any current/historical portal follower link and unresolved workspace deliveries. Any blocked case remains untouched. The eligibility read is not a distributed execution lock, so maintenance requires verified ingress/consumer drain and no concurrent normal writers. No claim that all 587 historical closures qualify.
- Maintenance scan uses rotating bounded pages and serial groups, MT5 only; TP and TP-related activity deferred for independent protection review. Dedicated cron branch suppresses normal scheduled workloads during maintenance, retains replication. No production mode or account switches changed.
- Dry-run default in maintenance: fresh broker reads and DB eligibility only; zero repair DO requests, no state changes. Apply separately requires exact opt-in. Report eligible/blocked/deferred/reconciled/unchanged aggregate counts.
- Active-state retrieval: opt-in transient shared index of active keys; initial full scan, bounded multi-key reads, incremental membership on local writes, invalidation/fallback on overlaps/missing keys/restart; no new durable index keys or migrations. Normal unflagged behavior unchanged.
- Regression coverage: exact management scoping, MT5 rejected close proof, partial replay and remaining quantity, maintenance scanner/cron/no execution, D1 guard and integrated DO route, active index. Initial post-MT5 CI 47332091397 and maintenance guard CI 47332996879 passed; intermediate active-index test exposed a reference-sharing test-double mismatch (real storage returns cloned values); test double corrected in bc25ab3. Latest exact-head CI required before review.

### Safe rollout sequence (not authorization to deploy)
1. Review full PR and exact-head CI. Normal monitoring frequencies unchanged. No changes to live controls or data authority now.
2. Enable only independently reviewed resource optimizations in controlled environment; optional flags PENDING_ORDER_NOOP_FILTER_ENABLED=false (rollback), BROKER_OBSERVATION_BATCH_ENABLED=true, TRADE_STATE_ACTIVE_INDEX_ENABLED=true, TRADING_DO_SCAN_DIAGNOSTICS_ENABLED=true. Keep repair mode unset for normal operations. Verify actual request/row counts and DEMO parity.
3. Before any historical reconciliation, operator schedules maintenance, pauses/drains ingress, queue consumers and in-flight actions, reconciles outstanding deliveries and checks follower/TP obligations, disables persisted trading access, broker execution and live broker execution controls and independently confirms no concurrent writers. Neither the flag nor the eligibility reads themselves pause external listeners/consumers. Do not use with active trading.
4. Set BROKER_ACTIVITY_RECONCILIATION_MODE=maintenance and BROKER_ACTIVITY_RECONCILIATION_DRAINED=true only after verified drain; leave BROKER_ACTIVITY_RECONCILIATION_APPLY unset/false. Review dry-run outcomes, fresh broker evidence, blocked obligations and authority/replication. Read-only database audits remain separate from broker reads.
5. Only with explicit operator approval and after successful dry run, set BROKER_ACTIVITY_RECONCILIATION_APPLY=true. Apply bounded state-only repairs; inspect persisted/replicated state and audit counts. No manual mass SQL status update or historical command replay.
6. Remove maintenance flags, validate authority/parity and controls, resume verified ingress/consumers and monitoring in agreed sequence. Compare Cloudflare namespace requests, duration, SQL row metrics and actual remaining open candidates; do not assume 98% savings.

### Remaining release blockers
- Permanent normal-mode handling of broker-originated full/partial close activity with separate durable follower obligations and concurrency-safe state writes: maintenance route is not an online repair lock; legacy normal activity orchestration still exists and can create CLOSE/CLOSE_PARTIAL intents. Exact scoping and MT5 recovery reduce harm but do not replace that workflow. Do not market maintenance mode as a complete automatic future lifecycle solution.
- Follower-linked and TP-dependent historical rows deliberately deferred; independent proof/obligation review required rather than skipping or resending. Workspace unsettled deliveries (owner baseline included pending/retryable) may block repair.
- Verify actual D1/PostgreSQL parity and replication in controlled environment before storage authority switch. No PG promotion or real live broker tests conducted here.
- No production deployment, state changes, cloud provider migration or production resource savings verified.
