import { classifyBrokerPositionActivity, classifyBrokerTpFill, classifyBrokerProtectionChange } from './broker_tp_fill_detection.js';

function text(value) { return String(value ?? '').trim(); }
function accountPlatform(account = {}) { return text(account.platform).toLowerCase(); }
function accountEnvironment(account = {}) { return text(account.environment).toLowerCase(); }
function isTrue(value) { return value === true; }
function samePrice(left, right) {
  const a = left == null || left === '' ? null : Number(left);
  const b = right == null || right === '' ? null : Number(right);
  if (a == null && b == null) return true;
  return Number.isFinite(a) && Number.isFinite(b)
    && Math.abs(a - b) <= Math.max(1e-9, Math.abs(a) * 1e-10, Math.abs(b) * 1e-10);
}
function protectionRepairState(candidate, nowMs) {
  const previousAttempt = Number(String(candidate?.lastBrokerSourceVersion || '').match(/^PROTECTION_REPAIR_ATTEMPT:(\d+)$/)?.[1] || 0);
  const lastStatus = String(candidate?.lastBrokerStatus || '').toUpperCase();
  if (!['PROTECTION_REPAIR_SENT', 'PROTECTION_REPAIR_FAILED'].includes(lastStatus) || previousAttempt < 1) {
    return { due: true, attempt: 1 };
  }
  const delays = [60_000, 120_000, 300_000, 900_000, 1_800_000, 3_600_000];
  const delay = delays[Math.min(previousAttempt - 1, delays.length - 1)];
  const observedAt = candidate?.lastBrokerObservedAt == null ? NaN : Number(candidate.lastBrokerObservedAt);
  return { due: Number.isFinite(observedAt) && Number(nowMs) - observedAt >= delay, attempt: previousAttempt + 1 };
}

function identityMatches(account, candidate, snapshot) {
  const environment = accountEnvironment(account);
  return Boolean(snapshot)
    && text(snapshot.accountId) === text(account.account_id ?? account.brokerAccountId)
    && text(snapshot.positionId) === text(candidate.brokerPositionId)
    && text(snapshot.environment).toLowerCase() === environment
    && snapshot.isLive === (environment === 'live');
}

/** Scan bounded open TP legs and hand only confirmed broker fills to orchestration. */
export function createBrokerTpProtectionRuntime({
  loadCandidates,
  loadSourceEvent,
  loadAccount,
  readPositionCloseStatus,
  readPositionStatus = null,
  recordManagementEvent,
  applyTargetHit,
  recordActivityEvent = null,
  applyActivity = null,
  recordProtectionEvent = null,
  applyProtectionChange = null,
  recordObservation = null,
  reconcileActivity = null,
  maxCandidates = 50,
  clock = Date.now,
} = {}) {
  for (const [name, fn] of Object.entries({ loadCandidates, loadSourceEvent, loadAccount, readPositionCloseStatus, recordManagementEvent, applyTargetHit })) {
    if (typeof fn !== 'function') throw new TypeError(`${name} is required`);
  }
  return async function run(env = {}) {
    if (env.BROKER_TP_PROTECTION_ENABLED === 'false') return { status: 'disabled', scanned: 0, confirmed: 0, applied: 0, skipped: 0 };
    const maintenance = env.BROKER_ACTIVITY_RECONCILIATION_MODE === 'maintenance';
    if (maintenance && (env.BROKER_ACTIVITY_RECONCILIATION_DRAINED !== 'true' || typeof reconcileActivity !== 'function')) {
      return { status: 'blocked', reason: 'MAINTENANCE_RECONCILIATION_NOT_READY', scanned: 0, applied: 0 };
    }
    const minute = Math.floor(Number(clock()) / 60000);
    const protectionEnabled = env.BROKER_POSITION_PROTECTION_SYNC_ENABLED !== 'false';
    // One minute is the hard lower bound. This is only a re-observation
    // throttle for unchanged open positions, never a trade expiry/failure
    // timeout; older legs remain due until they are successfully observed.
    const observationIntervalMs = Math.max(60_000, Number(env.BROKER_POSITION_SNAPSHOT_INTERVAL_MS) || 60_000);
    const observationDueBefore = new Date(Number(clock()) - observationIntervalMs).toISOString();
    const loadedCandidates = await loadCandidates({ limit: maxCandidates, pageSeed: minute, observationDueBefore, ...(maintenance ? { repairMode: true } : {}) });
    const candidatePool = (Array.isArray(loadedCandidates) ? loadedCandidates : []).sort((a, b) =>
      text(a.workspaceId).localeCompare(text(b.workspaceId))
      || text(a.tradeAccountId).localeCompare(text(b.tradeAccountId))
      || text(a.groupId).localeCompare(text(b.groupId))
      || Number(a.targetIndex || 0) - Number(b.targetIndex || 0));
    // The persistence query already returns a due, bounded page. Keep every
    // due leg in that page so a fast leg without TP and later completion legs
    // can each receive a protection snapshot; do not collapse the group back
    // to its first target here.
    const pages = Math.max(1, Math.ceil(candidatePool.length / maxCandidates));
    const start = (minute % pages) * maxCandidates;
    const candidates = candidatePool.slice(start, start + maxCandidates);
    const groups = new Map();
    for (const candidate of candidates) {
      const key = `${candidate.workspaceId}:${candidate.tradeAccountId}:${candidate.groupId}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(candidate);
    }
    let confirmed = 0; let applied = 0; let activities = 0; let protections = 0; let skipped = 0; let failed = 0;
    let reconciled = 0; let repairBlocked = 0; let repairUnchanged = 0; let repairDeferredTp = 0; let repairEligible = 0;
    const observe = async (details) => {
      if (typeof recordObservation !== 'function') return;
      try { await recordObservation(details); } catch {}
    };
    const groupBatches = [...groups.values()];
    const concurrency = maintenance ? 1 : 5;
    for (let offset = 0; offset < groupBatches.length; offset += concurrency) {
      const results = await Promise.all(groupBatches.slice(offset, offset + concurrency).map(async (batch) => {
        let groupConfirmed = 0; let groupApplied = 0; let groupSkipped = 0; let groupFailed = 0;
        for (const candidate of batch) {
      try {
        const account = await loadAccount(candidate.workspaceId, candidate.tradeAccountId);
        if (!account || text(account.workspace_id ?? account.workspaceId) !== candidate.workspaceId
          || text(account.id ?? account.accountId) !== candidate.tradeAccountId
          || !isTrue(account.is_active ?? account.isActive) || (!maintenance && !isTrue(account.execution_enabled ?? account.executionEnabled))) { groupSkipped++; continue; }
        const platform = accountPlatform(account);
        const environment = accountEnvironment(account);
        if (!['mt5', 'ctrader'].includes(platform) || (maintenance && platform !== 'mt5') || !['demo', 'live'].includes(environment)) { groupSkipped++; continue; }
        const snapshot = await readPositionCloseStatus({ account, candidate, nowMs: Number(clock()) });
        const closeIdentityMatches = identityMatches(account, candidate, snapshot);
        if (maintenance) {
          // Never enter the broker management pipeline in repair mode.
          if (!closeIdentityMatches) { repairBlocked++; groupSkipped++; continue; }
          const detection = classifyBrokerTpFill({ platform, leg: candidate, snapshot });
          const activity = classifyBrokerPositionActivity({ platform, leg: candidate, snapshot });
          if (detection.status === 'TP_CONFIRMED' || String(activity.kind || '').includes('TAKE_PROFIT')) {
            repairDeferredTp++; groupSkipped++; continue;
          }
          if (activity.status !== 'ACTIVITY_CONFIRMED') { repairBlocked++; groupSkipped++; continue; }
          const result = await reconcileActivity({ candidate, account, snapshot, nowMs: Number(clock()) });
          if (result?.outcome === 'APPLIED') { reconciled++; groupApplied++; }
          else if (result?.outcome === 'UNCHANGED') { repairUnchanged++; }
          else if (result?.outcome === 'ELIGIBLE') { repairEligible++; }
          else { repairBlocked++; groupSkipped++; }
          continue;
        }
        const canUsePositionStatus = protectionEnabled && typeof readPositionStatus === 'function' && snapshot?.isOpen !== false;
        if (!closeIdentityMatches && !canUsePositionStatus) {
          await observe({ candidate, account, snapshot, status: 'UNRESOLVED', reason: 'BROKER_SNAPSHOT_IDENTITY_MISMATCH', nowMs: Number(clock()) });
          groupSkipped++; continue;
        }
        const detection = closeIdentityMatches ? classifyBrokerTpFill({ platform, leg: candidate, snapshot }) : { status: 'UNRESOLVED', reason: 'BROKER_CLOSE_UNAVAILABLE' };
        const activity = closeIdentityMatches && detection.status !== 'TP_CONFIRMED'
          ? classifyBrokerPositionActivity({ platform, leg: candidate, snapshot }) : null;
        // A confirmed terminal activity has its own final observation below.
        // Do not first persist the TP classifier's transient UNRESOLVED result:
        // that doubles writes and can suppress the real evidence at equal timestamps.
        const terminalActivity = snapshot?.isOpen === false && activity?.status === 'ACTIVITY_CONFIRMED';
        if (env.BROKER_ACTIVITY_ONLINE_RECONCILIATION_ENABLED === 'true' && typeof reconcileActivity === 'function'
          && terminalActivity && platform === 'mt5' && ['MANUAL','STOP_LOSS'].includes(activity.kind)) {
          const result = await reconcileActivity({ candidate,account,snapshot,nowMs:Number(clock()) });
          if (['APPLIED','UNCHANGED'].includes(result?.outcome)) {
            reconciled += result.outcome==='APPLIED' ? 1 : 0;
            repairUnchanged += result.outcome==='UNCHANGED' ? 1 : 0;
            groupApplied += result.outcome==='APPLIED' ? 1 : 0;
            continue;
          }
          // Unproven/follower-linked/TP cases retain the existing lifecycle.
          // No claim of complete online reconciliation is made for them.
          if (result?.outcome==='ELIGIBLE') repairEligible++;
          else repairBlocked++;
        }
        // When an open-position snapshot is available, persist one combined
        // protection observation below instead of writing a redundant
        // unresolved close-history observation first.
        if (!terminalActivity && !(protectionEnabled && typeof readPositionStatus === 'function' && snapshot?.isOpen !== false)) {
          await observe({ candidate, account, snapshot, status: detection.status, reason: detection.reason ?? null,
            dealIds: detection.dealIds ?? [], nowMs: Number(clock()) });
        }
        if (detection.status !== 'TP_CONFIRMED') {
          if (protectionEnabled && typeof readPositionStatus === 'function' && snapshot?.isOpen !== false) {
            const positionSnapshot = await readPositionStatus({ account, candidate, nowMs: Number(clock()) });
            if (identityMatches(account, candidate, positionSnapshot)) {
              const protection = classifyBrokerProtectionChange({ platform, leg: candidate, snapshot: positionSnapshot });
              const repairState = protection.restoredMissingProtection === true
                ? protectionRepairState(candidate, Number(clock())) : null;
              if (repairState && !repairState.due) { groupSkipped++; continue; }
              const protectionForAttempt = repairState
                ? { ...protection, repairAttempt: repairState.attempt } : protection;
              const alreadyApplied = protection.status === 'PROTECTION_CHANGED'
                && protection.restoredMissingProtection !== true
                && String(candidate.lastBrokerStatus || '').toUpperCase() === 'PROTECTION_SYNCED'
                && text(candidate.lastBrokerSnapshotFingerprint) === text(protection.fingerprint);
              if (protection.status !== 'PROTECTION_CHANGED' || alreadyApplied) {
                await observe({ candidate, account, snapshot: positionSnapshot,
                  status: protection.status === 'PROTECTION_CHANGED' ? 'NO_CHANGE' : protection.status,
                  reason: protection.reason ?? null,
                  snapshotFingerprint: protection.fingerprint ?? candidate.lastBrokerSnapshotFingerprint ?? null,
                  nowMs: Number(clock()) });
              } else {
                // Leave the fingerprint and authoritative protection values
                // untouched until management/follower propagation succeeds.
                // That makes an interrupted delivery eligible for retry.
                if (protection.restoredMissingProtection !== true) {
                  await observe({ candidate, account, snapshot: positionSnapshot, status: 'PROTECTION_PENDING',
                    reason: protection.reason ?? null, nowMs: Number(clock()) });
                }
              }
              if (protection.status === 'PROTECTION_CHANGED' && !alreadyApplied
                && typeof recordProtectionEvent === 'function' && typeof applyProtectionChange === 'function') {
                const sourceEvent = await loadSourceEvent(candidate);
                if (sourceEvent?.sourceId) {
                  const event = await recordProtectionEvent({ candidate, account, protection: protectionForAttempt, sourceEvent, nowMs: Number(clock()) });
                  if (event?.eventId) {
                    const outcome = await applyProtectionChange({ candidate, account, protection: protectionForAttempt, sourceEvent, event, nowMs: Number(clock()) });
                    if (outcome?.execution?.status === 'SUCCEEDED') {
                      protections++;
                      applied++;
                      if (protection.restoredMissingProtection === true) {
                        // A successful modify request is not proof that the
                        // broker accepted it. Do not advance the snapshot
                        // fingerprint or persist missing protection as synced;
                        // the next due snapshot must confirm the actual state.
                        await observe({ candidate, account, snapshot: positionSnapshot, status: 'PROTECTION_REPAIR_SENT',
                          reason: `PROTECTION_REPAIR_ATTEMPT:${repairState.attempt}`, nowMs: Number(clock()) });
                      } else {
                        await observe({ candidate, account, snapshot: positionSnapshot, status: 'PROTECTION_SYNCED',
                          snapshotFingerprint: protection.fingerprint,
                          ...(protection.stopLoss !== undefined && !samePrice(protection.stopLoss, candidate.stopLoss)
                            ? { stopLoss: protection.stopLoss } : {}),
                          ...(protection.takeProfit !== undefined && !samePrice(protection.takeProfit, candidate.takeProfit)
                            ? { takeProfit: protection.takeProfit } : {}),
                          nowMs: Number(clock()) });
                      }
                    } else if (protection.restoredMissingProtection === true) {
                      await observe({ candidate, account, snapshot: positionSnapshot, status: 'PROTECTION_REPAIR_FAILED',
                        reason: `PROTECTION_REPAIR_ATTEMPT:${repairState.attempt}`, nowMs: Number(clock()) });
                    }
                  }
                }
              }
            } else {
              await observe({ candidate, account, snapshot: positionSnapshot, status: 'UNRESOLVED', reason: 'BROKER_POSITION_STATUS_IDENTITY_MISMATCH', nowMs: Number(clock()) });
            }
          }
          if (!closeIdentityMatches) { groupSkipped++; continue; }
          if (activity?.status === 'ACTIVITY_CONFIRMED') {
            await observe({ candidate, account, snapshot, status: activity.status, reason: activity.kind, dealIds: activity.dealIds, nowMs: Number(clock()) });
            if (typeof recordActivityEvent === 'function' && typeof applyActivity === 'function') {
              const sourceEvent = await loadSourceEvent(candidate);
              if (sourceEvent?.sourceId) {
                const event = await recordActivityEvent({ candidate, account, activity, sourceEvent, nowMs: Number(clock()) });
                if (event?.eventId) {
                  activities++;
                  const outcome = await applyActivity({ candidate, account, activity, sourceEvent, event, nowMs: Number(clock()) });
                  if (outcome?.execution?.status === 'SUCCEEDED' || outcome?.simulation?.status === 'SIMULATED') applied++;
                }
              }
            }
          }
          groupSkipped++; continue;
        }
        if ((account.safety_policy ?? account.safetyPolicy)?.autoTpProtection !== true) { groupSkipped++; continue; }
        const sourceEvent = await loadSourceEvent(candidate);
        if (!sourceEvent?.sourceId) { groupSkipped++; continue; }
        const event = await recordManagementEvent({ candidate, account, detection, sourceEvent, nowMs: Number(clock()) });
        if (!event?.eventId) { groupFailed++; continue; }
        groupConfirmed++;
        const outcome = await applyTargetHit({ candidate, account, detection, sourceEvent, event, nowMs: Number(clock()) });
        if (outcome?.execution?.status === 'SUCCEEDED' || outcome?.simulation?.status === 'SIMULATED') groupApplied++;
        else groupSkipped++;
      } catch (error) {
        if (!maintenance) await observe({ candidate, status: 'FAILED', reason: text(error?.code) || 'BROKER_TP_SCAN_FAILED', nowMs: Number(clock()) });
        groupFailed++;
      }
        }
        return { confirmed: groupConfirmed, applied: groupApplied, skipped: groupSkipped, failed: groupFailed };
      }));
      for (const result of results) {
        confirmed += result.confirmed; applied += result.applied; skipped += result.skipped; failed += result.failed;
      }
    }
    return { status: failed ? (confirmed || activities || protections ? 'partial' : 'failed') : 'ok', scanned: candidates.length, confirmed, ...(activities ? { activities } : {}), ...(protections ? { protections } : {}), applied, skipped, failed, ...((maintenance || env.BROKER_ACTIVITY_ONLINE_RECONCILIATION_ENABLED === 'true') ? { reconciled, repairBlocked, repairUnchanged, repairDeferredTp, repairEligible } : {}) };
  };
}
