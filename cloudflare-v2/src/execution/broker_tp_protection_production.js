import { createSupabaseTradeStatePersistence } from '../persistence/supabase_trade_state_persistence.js';
import { createV1SimulationDependencies } from '../pipeline/v1_simulation_deps.js';
import { orchestrateTradingEventSimulation } from '../pipeline/v1_orchestrator.js';
import { runV1ProductionExecutionStage } from '../pipeline/v1_execution_stage.js';
import { createBrokerTpProtectionRuntime } from './broker_tp_protection_runtime.js';
import { createBrokerObservationBatcher } from './broker_observation_batcher.js';
import { createProductionExecutionDependencies } from './production_execution_deps_unified.js';

function text(value) { return String(value ?? '').trim(); }
function errorOf(error, label) { if (error) throw new Error(`${label}: ${error.message || 'unknown error'}`); }

async function stableEventKey(candidate, detection) {
  const identity = [candidate.tradeAccountId, candidate.brokerPositionId, candidate.targetIndex, ...detection.dealIds].join(':');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  const hash = [...new Uint8Array(digest)].map((part) => part.toString(16).padStart(2, '0')).join('');
  return `broker-tp:${candidate.tradeAccountId}:${candidate.brokerPositionId}:${hash}`;
}

async function stableProtectionEventKey(candidate, protection) {
  const repairAttempt = protection.restoredMissingProtection === true
    ? Number(protection.repairAttempt) || 1 : null;
  const identity = [candidate.tradeAccountId, candidate.brokerPositionId, candidate.targetIndex,
    protection.fingerprint, repairAttempt].join(':');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  const hash = [...new Uint8Array(digest)].map((part) => part.toString(16).padStart(2, '0')).join('');
  return `broker-protection:${candidate.tradeAccountId}:${candidate.brokerPositionId}:${hash}`;
}

function observationPayload({ status, reason, dealIds, snapshotFingerprint = null, stopLoss, takeProfit, nowMs }) {
  return { observedAt: Number(nowMs), status, sourceVersion: text(reason) || null, snapshotFingerprint: text(snapshotFingerprint) || null,
    ...(stopLoss !== undefined ? { stopLoss } : {}),
    ...(takeProfit !== undefined ? { takeProfit } : {}),
    dealIds: Array.isArray(dealIds) ? dealIds.map(String) : [] };
}

async function sendObservationRequest(env, workspaceId, path, payload) {
  const token = text(env.TRADE_STATE_INTERNAL_TOKEN);
  const namespace = env.TRADE_STATE_NAMESPACE;
  if (!token || !namespace?.idFromName || !namespace?.get) throw new Error('TRADE_STATE_UNAVAILABLE');
  const stub = namespace.get(namespace.idFromName(workspaceId));
  const response = await stub.fetch(`https://trade-state.internal${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-mkety-internal-token': token, 'x-mkety-workspace-id': workspaceId },
    body: JSON.stringify(payload),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`TRADE_STATE_${response.status}`);
  return result;
}

async function applyBrokerObservation(env, input) {
  const { candidate } = input;
  return sendObservationRequest(env, candidate.workspaceId,
    `/groups/${encodeURIComponent(candidate.groupId)}/legs/${encodeURIComponent(candidate.legId)}/broker-observation`,
    observationPayload(input));
}

async function applyBrokerObservationBatch(env, workspaceId, inputs) {
  const items = inputs.map(input => {
    const candidate = input.candidate;
    if (candidate.workspaceId !== workspaceId) throw new Error('BROKER_OBSERVATION_WORKSPACE_MISMATCH');
    return { groupId: candidate.groupId, legId: candidate.legId, tradeAccountId: candidate.tradeAccountId,
      brokerPositionId: candidate.brokerPositionId, observation: observationPayload(input) };
  });
  const result = await sendObservationRequest(env, workspaceId, '/broker-observations/batch', { items });
  return result.results;
}

export function createProductionBrokerTpProtectionRuntime({
  persistenceFactory = createSupabaseTradeStatePersistence,
  simulationDepsFactory = createV1SimulationDependencies,
  orchestrateFn = orchestrateTradingEventSimulation,
  executionStageFn = runV1ProductionExecutionStage,
  executionDepsFactory,
  clock = Date.now,
} = {}) {
  return async function run(env = {}, { persistenceRuntime = null } = {}) {
    if (env.BROKER_TP_PROTECTION_ENABLED === 'false') return { status: 'disabled', scanned: 0, confirmed: 0, applied: 0, skipped: 0 };
    const maintenance = env.BROKER_ACTIVITY_RECONCILIATION_MODE === 'maintenance';
    const online = env.BROKER_ACTIVITY_ONLINE_RECONCILIATION_ENABLED === 'true' && !maintenance;
    if (maintenance) {
      if (env.BROKER_ACTIVITY_RECONCILIATION_DRAINED !== 'true' || !persistenceRuntime?.runtimeControls?.getExecutionControls) {
        return { status: 'blocked', reason: 'MAINTENANCE_RECONCILIATION_NOT_READY', scanned: 0, applied: 0 };
      }
      const controls = await persistenceRuntime.runtimeControls.getExecutionControls();
      if (!['tradingAccess', 'brokerExecution', 'liveBrokerExecution'].every(key => controls?.[key]?.ok === true && controls[key].enabled === false)) {
        return { status: 'blocked', reason: 'MAINTENANCE_CONTROLS_NOT_DISABLED', scanned: 0, applied: 0 };
      }
    }
    const persistence = persistenceRuntime ? null : await persistenceFactory(env);
    const supabase = persistence?.supabase || null;
    if (!persistenceRuntime && !supabase) throw new Error('broker TP persistence client unavailable');

    async function loadSourceEvent(candidate) {
      if (!candidate.sourceEventId) return null;
      if (persistenceRuntime) {
        const sourceEvent = await persistenceRuntime.ingest.eventStore.getById(candidate.workspaceId, candidate.sourceEventId);
        if (!sourceEvent?.source_connection_id) return null;
        const sourceConnection = await persistenceRuntime.sourceConnections.getSource(candidate.workspaceId, sourceEvent.source_connection_id);
        if (!sourceConnection) return null;
        return { sourceId: String(sourceConnection.id), sourceInstanceId: candidate.sourceInstanceId || sourceConnection.source_instance_id || sourceConnection.sourceInstanceId || null,
          sourceEventId: String(sourceEvent.id), sourceType: String(sourceEvent.source_type || 'BROKER'),
          sourceExternalId: String(sourceEvent.source_external_id || sourceEvent.external_event_id || ''),
          metadata: sourceEvent.metadata && typeof sourceEvent.metadata === 'object' ? sourceEvent.metadata : {} };
      }
      const { data: sourceEvent, error } = await supabase.from('trading_events')
        .select('id,source_connection_id,source_type,source_external_id,external_event_id,occurred_at,metadata')
        .eq('workspace_id', candidate.workspaceId).eq('id', candidate.sourceEventId).maybeSingle();
      errorOf(error, 'source event lookup failed');
      if (!sourceEvent?.source_connection_id) return null;
      const { data: sourceConnection, error: sourceError } = await supabase.from('source_connections')
        .select('id,source_instance_id').eq('workspace_id', candidate.workspaceId)
        .eq('id', sourceEvent.source_connection_id).maybeSingle();
      errorOf(sourceError, 'source connection lookup failed');
      return sourceConnection ? {
        sourceId: String(sourceConnection.id), sourceInstanceId: candidate.sourceInstanceId || sourceConnection.source_instance_id || null,
        sourceEventId: String(sourceEvent.id), sourceType: String(sourceEvent.source_type || 'BROKER'),
        sourceExternalId: String(sourceEvent.source_external_id || sourceEvent.external_event_id || ''),
        metadata: sourceEvent.metadata && typeof sourceEvent.metadata === 'object' ? sourceEvent.metadata : {},
      } : null;
    }

    async function recordManagementEvent({ candidate, detection, sourceEvent, nowMs }) {
      const externalEventId = await stableEventKey(candidate, detection);
      const eventBody = {
        workspace_id: candidate.workspaceId, source_connection_id: sourceEvent.sourceId,
        external_event_id: externalEventId, event_version: '1.0', source_type: sourceEvent.sourceType,
        source_external_id: sourceEvent.sourceExternalId || externalEventId,
        occurred_at: new Date(Number(nowMs)).toISOString(), raw_text: 'Broker take-profit fill detected',
        structured_payload: { kind: 'BROKER_TP_FILL', brokerPositionId: detection.positionId,
          targetIndex: candidate.targetIndex, dealIds: detection.dealIds },
        thread: {}, metadata: { ...sourceEvent.metadata, broker_fill: { kind: 'TAKE_PROFIT',
          tradeAccountId: candidate.tradeAccountId, brokerPositionId: detection.positionId,
          targetIndex: candidate.targetIndex, dealIds: detection.dealIds } },
        processing_status: 'MANAGEMENT',
        canonical_intent: { status: 'MANAGEMENT', management: { type: 'TARGET_HIT', targetIndex: candidate.targetIndex,
          brokerPositionId: detection.positionId, tradeAccountId: candidate.tradeAccountId } },
      };
      let eventId;
      if (persistenceRuntime) {
        const reserved = await persistenceRuntime.ingest.eventStore.reserve(eventBody);
        eventId = text(reserved?.eventId);
      } else {
      const { data: inserted, error: insertError } = await supabase.from('trading_events')
        .upsert(eventBody, { onConflict: 'workspace_id,source_connection_id,external_event_id', ignoreDuplicates: true })
        .select('id').maybeSingle();
      errorOf(insertError, 'broker TP event persistence failed');
      eventId = text(inserted?.id);
      if (!eventId) {
        const { data: existing, error } = await supabase.from('trading_events').select('id')
          .eq('workspace_id', candidate.workspaceId).eq('source_connection_id', sourceEvent.sourceId)
          .eq('external_event_id', externalEventId).maybeSingle();
        errorOf(error, 'broker TP event recovery failed');
        eventId = text(existing?.id);
      }
      }
      if (!eventId) throw new Error('broker TP event id unavailable');
      const event = {
        workspace_hint: candidate.workspaceId, external_event_id: externalEventId,
        source_external_id: sourceEvent.sourceExternalId || externalEventId,
        occurred_at: eventBody.occurred_at, text: eventBody.raw_text,
        structured_payload: eventBody.structured_payload, thread: {},
        source: { instance_id: sourceEvent.sourceInstanceId }, metadata: eventBody.metadata,
      };
      return { eventId, event, sourceId: sourceEvent.sourceId,
        interpretation: eventBody.canonical_intent };
    }

    async function recordActivityEvent({ candidate, activity, sourceEvent, nowMs }) {
      const externalEventId = await stableEventKey(candidate, activity);
      const isPartial = String(activity.kind || '').startsWith('PARTIAL_');
      const fraction = isPartial && Number(activity.initialLots) > 0
        ? Math.min(1, Math.max(0.000001, Number(activity.closedLots) / Number(activity.initialLots)))
        : null;
      const management = isPartial ? { type: 'CLOSE_PARTIAL', fraction, brokerPositionId: activity.positionId, tradeAccountId: candidate.tradeAccountId } : { type: 'CLOSE', brokerPositionId: activity.positionId, tradeAccountId: candidate.tradeAccountId };
      const eventBody = {
        workspace_id: candidate.workspaceId, source_connection_id: sourceEvent.sourceId,
        external_event_id: externalEventId, event_version: '1.0', source_type: sourceEvent.sourceType,
        source_external_id: sourceEvent.sourceExternalId || externalEventId, occurred_at: new Date(Number(nowMs)).toISOString(),
        raw_text: `Broker ${String(activity.kind || 'position activity').toLowerCase()} detected`,
        structured_payload: { kind: 'BROKER_POSITION_ACTIVITY', brokerPositionId: activity.positionId, dealIds: activity.dealIds, activityKind: activity.kind, closedLots: activity.closedLots, initialLots: activity.initialLots },
        thread: {}, metadata: { ...sourceEvent.metadata, broker_activity: { kind: activity.kind, tradeAccountId: candidate.tradeAccountId, brokerPositionId: activity.positionId, dealIds: activity.dealIds } },
        processing_status: 'MANAGEMENT', canonical_intent: { status: 'MANAGEMENT', management },
      };
      let eventId;
      if (persistenceRuntime) {
        const reserved = await persistenceRuntime.ingest.eventStore.reserve(eventBody);
        eventId = text(reserved?.eventId);
      } else {
        const { data: inserted, error: insertError } = await supabase.from('trading_events').upsert(eventBody, { onConflict: 'workspace_id,source_connection_id,external_event_id', ignoreDuplicates: true }).select('id').maybeSingle();
        errorOf(insertError, 'broker activity event persistence failed');
        eventId = text(inserted?.id);
        if (!eventId) {
          const { data: existing, error } = await supabase.from('trading_events').select('id').eq('workspace_id', candidate.workspaceId).eq('source_connection_id', sourceEvent.sourceId).eq('external_event_id', externalEventId).maybeSingle();
          errorOf(error, 'broker activity event recovery failed');
          eventId = text(existing?.id);
        }
      }
      if (!eventId) throw new Error('broker activity event id unavailable');
      return { eventId, event: { workspace_hint: candidate.workspaceId, external_event_id: externalEventId, source_external_id: sourceEvent.sourceExternalId || externalEventId, occurred_at: eventBody.occurred_at, text: eventBody.raw_text, structured_payload: eventBody.structured_payload, thread: {}, source: { instance_id: sourceEvent.sourceInstanceId }, metadata: eventBody.metadata }, sourceId: sourceEvent.sourceId, interpretation: eventBody.canonical_intent };
    }

    async function recordProtectionEvent({ candidate, protection, sourceEvent, nowMs }) {
      const externalEventId = await stableProtectionEventKey(candidate, protection);
      const management = protection.actions.length === 1 ? { ...protection.actions[0], brokerPositionId: protection.positionId, tradeAccountId: candidate.tradeAccountId }
        : { type: 'COMPOUND', actions: protection.actions, brokerPositionId: protection.positionId, tradeAccountId: candidate.tradeAccountId };
      const eventBody = {
        workspace_id: candidate.workspaceId, source_connection_id: sourceEvent.sourceId, external_event_id: externalEventId,
        event_version: '1.0', source_type: sourceEvent.sourceType, source_external_id: sourceEvent.sourceExternalId || externalEventId,
        occurred_at: new Date(Number(nowMs)).toISOString(), raw_text: 'Broker open-position protection change detected',
        structured_payload: { kind: 'BROKER_PROTECTION_CHANGE', brokerPositionId: protection.positionId, targetIndex: candidate.targetIndex,
          stopLoss: protection.stopLoss, takeProfit: protection.takeProfit, actions: protection.actions,
          restoredMissingProtection: protection.restoredMissingProtection === true,
          repairAttempt: protection.repairAttempt ?? null },
        thread: {}, metadata: { ...sourceEvent.metadata, broker_protection: { tradeAccountId: candidate.tradeAccountId,
          brokerPositionId: protection.positionId, targetIndex: candidate.targetIndex, fingerprint: protection.fingerprint,
          restoredMissingProtection: protection.restoredMissingProtection === true,
          repairAttempt: protection.repairAttempt ?? null } },
        processing_status: 'MANAGEMENT', canonical_intent: { status: 'MANAGEMENT', management },
      };
      let eventId;
      if (persistenceRuntime) eventId = text((await persistenceRuntime.ingest.eventStore.reserve(eventBody))?.eventId);
      else {
        const { data: inserted, error: insertError } = await supabase.from('trading_events').upsert(eventBody, { onConflict: 'workspace_id,source_connection_id,external_event_id', ignoreDuplicates: true }).select('id').maybeSingle();
        errorOf(insertError, 'broker protection event persistence failed');
        eventId = text(inserted?.id);
        if (!eventId) {
          const { data: existing, error } = await supabase.from('trading_events').select('id').eq('workspace_id', candidate.workspaceId).eq('source_connection_id', sourceEvent.sourceId).eq('external_event_id', externalEventId).maybeSingle();
          errorOf(error, 'broker protection event recovery failed'); eventId = text(existing?.id);
        }
      }
      if (!eventId) throw new Error('broker protection event id unavailable');
      return { eventId, event: { workspace_hint: candidate.workspaceId, external_event_id: externalEventId, source_external_id: sourceEvent.sourceExternalId || externalEventId, occurred_at: eventBody.occurred_at, text: eventBody.raw_text, structured_payload: eventBody.structured_payload, thread: {}, source: { instance_id: sourceEvent.sourceInstanceId }, metadata: eventBody.metadata }, sourceId: sourceEvent.sourceId, interpretation: eventBody.canonical_intent };
    }

    const depsByWorkspace = new Map();
    const accountLoadById = new Map();
    const observationStats = { observations: 0, singleRequests: 0, batchRequests: 0, failedRequests: 0, rejectedItems: 0 };
    const sendSingle = async input => {
      observationStats.singleRequests++;
      try { return await applyBrokerObservation(env, input); }
      catch (error) { observationStats.failedRequests++; throw error; }
    };
    const sendBatch = async (workspaceId, inputs) => {
      observationStats.batchRequests++;
      try { return await applyBrokerObservationBatch(env, workspaceId, inputs); }
      catch (error) { observationStats.failedRequests++; throw error; }
    };
    const transport = env.BROKER_OBSERVATION_BATCH_ENABLED === 'true'
      ? createBrokerObservationBatcher({ sendSingle, sendBatch }) : sendSingle;
    const recordObservation = async input => {
      observationStats.observations++;
      const result = await transport(input);
      if (['FAILED', 'MISMATCH'].includes(result?.outcome)) observationStats.rejectedItems++;
      return result;
    };
    const runtime = createBrokerTpProtectionRuntime({
      loadCandidates: async ({ limit, pageSeed, observationDueBefore, repairMode }) => persistenceRuntime
        ? persistenceRuntime.tradeState.listBrokerTpProtectionCandidates({ pageSize: limit, pageSeed, observationDueBefore, ...(repairMode ? { repairMode: true } : {}) })
        : persistence.listBrokerTpProtectionCandidates({ pageSize: limit, pageSeed, observationDueBefore }),
      loadAccount: async (workspaceId, accountId) => {
        if (!depsByWorkspace.has(workspaceId)) depsByWorkspace.set(workspaceId,
          (executionDepsFactory || createProductionExecutionDependencies)({ env, supabase, persistenceRuntime, workspaceId, scheduledObservations: !maintenance && !online }));
        const key = `${workspaceId}:${accountId}`;
        if (!accountLoadById.has(key)) accountLoadById.set(key,
          Promise.resolve(depsByWorkspace.get(workspaceId).accountLoader(workspaceId, accountId)));
        return accountLoadById.get(key);
      },
      loadSourceEvent,
      recordObservation,
      reconcileActivity: (maintenance || online) ? async ({ candidate, snapshot, nowMs }) => {
        // Online shadow mode leaves the existing scheduler unchanged and only
        // reads repair eligibility. Maintenance dry run never applies repair.
        if (online ? env.BROKER_ACTIVITY_ONLINE_RECONCILIATION_APPLY !== 'true' : env.BROKER_ACTIVITY_RECONCILIATION_APPLY !== 'true') {
          const check = online ? persistenceRuntime?.tradeState?.checkOnlineBrokerClosureEligibility : persistenceRuntime?.tradeState?.checkBrokerActivityRepairEligibility;
          if (typeof check !== 'function') return { outcome:'BLOCKED' };
          const eligibility = await check(
            candidate.workspaceId, candidate.groupId, candidate.legId, candidate.tradeAccountId, candidate.brokerPositionId, snapshot);
          return { outcome: eligibility?.eligible ? 'ELIGIBLE' : 'BLOCKED' };
        }
        // Authenticated broker identity was checked by the read adapter and
        // runtime. The DO rechecks authority, controls, binding and obligations.
        return sendObservationRequest(env, candidate.workspaceId,
          `/groups/${encodeURIComponent(candidate.groupId)}/legs/${encodeURIComponent(candidate.legId)}/reconcile-broker-activity`,
          { tradeAccountId: candidate.tradeAccountId, brokerPositionId: candidate.brokerPositionId,
            observedAt: nowMs, snapshot });
      } : null,
      recordActivityEvent,
      readPositionCloseStatus: async ({ account, candidate, nowMs }) => {
        const workspaceDeps = depsByWorkspace.get(candidate.workspaceId);
        if (typeof workspaceDeps?.readBrokerPositionCloseStatus !== 'function') return null;
        return workspaceDeps.readBrokerPositionCloseStatus({ workspaceId: candidate.workspaceId, account,
          brokerPositionId: candidate.brokerPositionId, symbol: candidate.symbol, side: candidate.side,
          openedAt: candidate.groupCreatedAt ?? candidate.createdAt, nowMs, scheduledObservation: !maintenance && !online });
      },
      readPositionStatus: async ({ account, candidate, nowMs }) => {
        const workspaceDeps = depsByWorkspace.get(candidate.workspaceId);
        if (typeof workspaceDeps?.readBrokerPositionStatus !== 'function') return null;
        return workspaceDeps.readBrokerPositionStatus({ workspaceId: candidate.workspaceId, account,
          brokerPositionId: candidate.brokerPositionId, symbol: candidate.symbol, side: candidate.side, nowMs, scheduledObservation: !maintenance && !online });
      },
      recordManagementEvent,
      applyTargetHit: async ({ candidate, event, sourceEvent }) => {
        const simulationDependencies = await simulationDepsFactory({ env, supabase, persistenceRuntime, event: event.event,
          interpretation: event.interpretation, eventId: event.eventId, sourceId: event.sourceId });
        const simulation = await orchestrateFn({ event: event.event, interpretation: event.interpretation,
          eventId: event.eventId, nowMs: Number(clock()) }, simulationDependencies);
        const result = { ok: true, duplicate: false, eventId: event.eventId, sourceId: sourceEvent?.sourceId,
          event: event.event, interpretation: event.interpretation };
        const execution = await executionStageFn({ env, supabase, persistenceRuntime, result, simulation });
        return { simulation, execution };
      },
      applyActivity: async ({ candidate, event, sourceEvent }) => {
        const simulationDependencies = await simulationDepsFactory({ env, supabase, persistenceRuntime, event: event.event, interpretation: event.interpretation, eventId: event.eventId, sourceId: event.sourceId });
        const simulation = await orchestrateFn({ event: event.event, interpretation: event.interpretation, eventId: event.eventId, nowMs: Number(clock()) }, simulationDependencies);
        const result = { ok: true, duplicate: false, eventId: event.eventId, sourceId: sourceEvent?.sourceId, event: event.event, interpretation: event.interpretation };
        const execution = await executionStageFn({ env, supabase, persistenceRuntime, result, simulation });
        return { simulation, execution };
      },
      recordProtectionEvent,
      applyProtectionChange: async ({ candidate, event, sourceEvent }) => {
        const simulationDependencies = await simulationDepsFactory({ env, supabase, persistenceRuntime, event: event.event, interpretation: event.interpretation, eventId: event.eventId, sourceId: event.sourceId });
        const simulation = await orchestrateFn({ event: event.event, interpretation: event.interpretation, eventId: event.eventId, nowMs: Number(clock()) }, simulationDependencies);
        const result = { ok: true, duplicate: false, eventId: event.eventId, sourceId: sourceEvent?.sourceId, event: event.event, interpretation: event.interpretation };
        const execution = await executionStageFn({ env, supabase, persistenceRuntime, result, simulation });
        return { simulation, execution };
      },
      clock,
    });
    try {
      const result = await runtime(env);
      if (env.TRADING_DO_SCAN_DIAGNOSTICS_ENABLED === 'true') {
        console.info(JSON.stringify({ event: 'trading_do_scan', operation: 'broker_protection',
          scanned: result.scanned, applied: result.applied, ...((maintenance || online) ? { reconciled: result.reconciled, repairBlocked: result.repairBlocked, repairEligible: result.repairEligible, repairUnchanged: result.repairUnchanged, repairDeferredTp: result.repairDeferredTp } : {}), ...observationStats }));
      }
      return result;
    } finally {
      await Promise.allSettled([...depsByWorkspace.values()].map(async (deps) => {
        if (typeof deps?.finalizeExecutionBatch === 'function') await deps.finalizeExecutionBatch();
      }));
    }
  };
}
