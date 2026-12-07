import { ingestTradingEvent } from '../pipeline/ingest.js';
import { orchestrateTradingEventSimulation } from '../pipeline/v1_orchestrator.js';
import { createV1SimulationDependencies } from '../pipeline/v1_simulation_deps.js';
import { runV1ProductionExecutionStage } from '../pipeline/v1_execution_stage.js';
import { createProductionExecutionDependencies } from '../execution/production_execution_deps_unified.js';
import { executeProductionPlan } from '../execution/production_execution_coordinator.js';
import { createSupabaseIngestStores } from '../storage/supabase_ingest_store.js';
import { createWorkspaceAIRouter } from '../ai/workspace_ai.js';
import { createProviderCircuitBreaker } from '../resilience/provider_circuit_breaker.js';
import { decryptSecret } from '../security/secret_box.js';
import { normalizeDestinationCredentialPlaintext } from '../destinations/destination_credentials_compat.js';
import { createTelegramDestinationAiFormatter } from '../destinations/telegram_ai_formatter.js';
import { createV1DestinationDeliveryStore } from '../destinations/v1_destination_delivery_stage.js';
import { runV1DestinationDeliveryAcceptanceStage } from '../destinations/v1_destination_delivery_acceptance.js';
import { createOperationJournalStore } from '../operations/operation_journal.js';
import { buildV1LifecycleEvidence, appendV1LifecycleEvidenceBestEffort } from '../operations/v1_lifecycle_evidence.js';
import { resolveTradingAccessRuntimeControl, resolveBrokerExecutionRuntimeControl } from '../persistence/supabase_runtime_control_store.js';

const ambiguityAiCircuitBreaker = createProviderCircuitBreaker();
const DEFAULT_MAX_BODY_BYTES = 256 * 1024;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}


async function readBodyLimited(request, maxBytes) {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let byteLength = 0;
  let rawBody = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > maxBytes) {
        try { await reader.cancel(); } catch {}
        const error = new Error('V1_EVENT_BODY_TOO_LARGE');
        error.code = 'V1_EVENT_BODY_TOO_LARGE';
        throw error;
      }
      rawBody += decoder.decode(value, { stream: true });
    }
    return rawBody + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

function blockedSimulation() {
  return {
    status: 'BLOCKED',
    executionEnabled: false,
    actions: [],
    error: 'simulation context unavailable',
  };
}

function blockedDestinationStage() {
  return {
    status: 'BLOCKED',
    succeeded: 0,
    failed: 0,
    rejected: 0,
    blocked: 0,
    outcomes: [],
    errorCode: 'DESTINATION_STAGE_FAILED',
  };
}

function skippedDuplicateDestinationStage() {
  return {
    status: 'SKIPPED_DUPLICATE',
    succeeded: 0,
    failed: 0,
    rejected: 0,
    blocked: 0,
    outcomes: [],
  };
}

async function defaultSupabaseFactory() {
  throw new Error('TRADING_STORAGE_RUNTIME_REQUIRED');
}

async function decryptDestinationCredentialsCompat(ciphertext, masterKey) {
  const plaintext = await decryptSecret(ciphertext, masterKey);
  return normalizeDestinationCredentialPlaintext(plaintext);
}

export async function handleV1EventsRequest(request, env = {}, {
  supabaseFactory = defaultSupabaseFactory,
  storesFactory = createSupabaseIngestStores,
  workspaceAiFactory = createWorkspaceAIRouter,
  aiCircuitBreaker = ambiguityAiCircuitBreaker,
  ingestFn = ingestTradingEvent,
  simulationDepsFactory = createV1SimulationDependencies,
  orchestrateFn = orchestrateTradingEventSimulation,
  executionStageFn = runV1ProductionExecutionStage,
  executionDepsFactory = createProductionExecutionDependencies,
  executeProductionFn = executeProductionPlan,
  tradingAccessControlResolver,
  brokerExecutionControlResolver,
  recoveryTradingAccessControlResolver = resolveTradingAccessRuntimeControl,
  recoveryBrokerExecutionControlResolver = resolveBrokerExecutionRuntimeControl,
  destinationStoreFactory = createV1DestinationDeliveryStore,
  destinationStageFn = runV1DestinationDeliveryAcceptanceStage,
  operationJournalStoreFactory = createOperationJournalStore,
  orchestrateDuplicates = false,
  persistenceRuntime = null,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
} = {}) {
  if (request.method !== 'POST') {
    return json({ ok: false, reason: 'METHOD_NOT_ALLOWED' }, 405);
  }

  const sourceId = request.headers.get('X-Mkety-Source-Id');
  const timestamp = request.headers.get('X-Mkety-Timestamp');
  const signature = request.headers.get('X-Mkety-Signature');
  if (!sourceId || !timestamp || !signature) {
    return json({ ok: false, reason: 'MISSING_SOURCE_AUTH_HEADERS' }, 401);
  }

  const masterKey = env.TRADING_MASTER_KEY;
  if (!masterKey) {
    return json({ ok: false, reason: 'TRADING_MASTER_KEY_NOT_CONFIGURED' }, 503);
  }
  const bodyLimit = Number.isFinite(Number(maxBodyBytes)) && Number(maxBodyBytes) > 0
    ? Number(maxBodyBytes)
    : DEFAULT_MAX_BODY_BYTES;
  const declaredLength = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declaredLength) && declaredLength > bodyLimit) {
    return json({ ok: false, reason: 'V1_EVENT_BODY_TOO_LARGE' }, 413);
  }

  try {
    let rawBody;
    try {
      rawBody = await readBodyLimited(request, bodyLimit);
    } catch (error) {
      if (error?.code === 'V1_EVENT_BODY_TOO_LARGE') return json({ ok: false, reason: 'V1_EVENT_BODY_TOO_LARGE' }, 413);
      throw error;
    }
    const supabase = persistenceRuntime ? null : await supabaseFactory(env);
    const stores = persistenceRuntime?.ingest || storesFactory(supabase, { masterKey });
    let operationJournal = null;
    try {
      operationJournal = operationJournalStoreFactory(persistenceRuntime?.operationJournal || supabase);
    } catch {
      operationJournal = null;
    }
    const journalLifecycle = async (payload) => {
      if (env.TRADING_SIGNAL_INCIDENT_DIAGNOSTICS === 'true' && payload.result?.ok) {
        const code = value => /^[A-Z][A-Z0-9_]{0,79}$/.test(String(value || '')) ? String(value) : 'UNKNOWN';
        console.info(JSON.stringify({ event: 'trading_signal_outcome', interpretation: code(payload.result?.interpretation?.status), duplicate: payload.result?.duplicate === true, planning: code(payload.simulation?.status), reason: code(payload.simulation?.reason), accounts: (payload.simulation?.accounts || []).slice(0,30).map(a=>({status:code(a.status),reason:code(a.reason),actions:Array.isArray(a.actions)?a.actions.length:0})), execution:code(payload.execution?.status), destination:code(payload.destinations?.status) }));
      }
      if (!operationJournal || (persistenceRuntime?.authority?.kind==='d1' && env.TRADING_PERSIST_OPERATION_LOGS==='false')) return;
      try {
        const rows = buildV1LifecycleEvidence({ sourceId, ...payload });
        await appendV1LifecycleEvidenceBestEffort(operationJournal, rows);
      } catch {
        // Operational evidence is strictly observational. It must never change
        // ingress, destination, broker execution, replay or reconciliation flow.
      }
    };

    const interpretationTimeoutMs = Math.max(100, Number(env.TRADING_V1_AI_TIMEOUT_MS || 12000));
    let workspaceAiRouterPromise = null;
    let workspaceAiRouterWorkspaceId = null;
    const aiRouterForWorkspace = (workspaceId) => {
      const trustedWorkspaceId = String(workspaceId ?? '').trim();
      if (!trustedWorkspaceId) return Promise.resolve(null);
      if (!workspaceAiRouterPromise || workspaceAiRouterWorkspaceId !== trustedWorkspaceId) {
        workspaceAiRouterWorkspaceId = trustedWorkspaceId;
        workspaceAiRouterPromise = Promise.resolve(workspaceAiFactory(persistenceRuntime?.aiProviders || supabase, trustedWorkspaceId, {
          masterKey,
          env,
          circuitBreaker: aiCircuitBreaker,
        }));
      }
      return workspaceAiRouterPromise;
    };

    const result = await ingestFn({
      rawBody,
      sourceId,
      timestamp,
      signature,
    }, {
      ...stores,
      interpretationTimeoutMs,
      aiRouterFactory: ({ source }) => aiRouterForWorkspace(source.workspace_id),
    });

    const recoveryReplay = request.headers.get('X-Mkety-Source-Recovery') === '1';
    const duplicateReplayRequested = orchestrateDuplicates || recoveryReplay;
    const allowDuplicateOrchestration = duplicateReplayRequested && result?.recoveryReady === true;
    if (!result?.ok || (result?.duplicate && !allowDuplicateOrchestration)) {
      const destinations = result?.ok && result?.duplicate ? skippedDuplicateDestinationStage() : null;
      await journalLifecycle({ result, ...(destinations ? { destinations } : {}) });
      const responseBody = result?.ok && result?.duplicate
        ? { ...result, destinations }
        : result;
      return json(responseBody, result?.ok ? 200 : Number(result?.status || 500));
    }

    // A queued/manual recovery must re-read the authoritative global controls
    // immediately before planning. This prevents a replay from persisting a
    // PLANNED group after an operator has turned trading or broker execution off.
    if (duplicateReplayRequested) {
      const combined = typeof persistenceRuntime?.runtimeControls?.getExecutionControls === 'function'
        ? await persistenceRuntime.runtimeControls.getExecutionControls()
        : null;
      const [tradingControl, brokerControl] = combined
        ? [combined.tradingAccess, combined.brokerExecution]
        : await Promise.all([
            recoveryTradingAccessControlResolver({ env, supabase, runtimeControls: persistenceRuntime?.runtimeControls }),
            recoveryBrokerExecutionControlResolver({ env, supabase, runtimeControls: persistenceRuntime?.runtimeControls }),
          ]);
      let recoveryBlockReason = null;
      if (tradingControl?.ok !== true) recoveryBlockReason = 'TRADING_RUNTIME_CONTROL_UNAVAILABLE';
      else if (tradingControl.enabled !== true) recoveryBlockReason = 'TRADING_ACCESS_DISABLED';
      else if (brokerControl?.ok !== true) recoveryBlockReason = 'BROKER_RUNTIME_CONTROL_UNAVAILABLE';
      else if (brokerControl.enabled !== true) recoveryBlockReason = 'BROKER_OWNER_SWITCH_OFF';
      if (recoveryBlockReason) {
        const simulation = { ...blockedSimulation(), reason: recoveryBlockReason };
        await journalLifecycle({ result, destinations: skippedDuplicateDestinationStage(), simulation });
        return json({ ...result, simulation, execution: { status: recoveryBlockReason } }, 200);
      }
    }

    // Destination delivery is independent of broker planning/execution. Start it
    // immediately, but contain all destination failures inside this branch so a
    // slow or failing Telegram/webhook destination cannot delay broker dispatch.
    const destinationPromise = result?.duplicate
      ? Promise.resolve(skippedDuplicateDestinationStage())
      : (async () => {
          try {
            const destinationStore = destinationStoreFactory(supabase, { masterKey, persistenceRuntime });
            const aiFormatterFactory = async () => {
              const router = await aiRouterForWorkspace(result?.event?.workspace_hint);
              return createTelegramDestinationAiFormatter(router);
            };
            return await destinationStageFn({
              workspaceId: result?.event?.workspace_hint,
              sourceId,
              event: result.event,
              interpretation: result.interpretation,
              env,
            }, {
              destinationStore,
              supabase,
              persistenceRuntime,
              decryptCredentials: decryptDestinationCredentialsCompat,
              aiFormatterFactory,
              aiCircuitBreaker,
            });
          } catch {
            return blockedDestinationStage();
          }
        })();

    let simulation;
    try {
      const dependencies = await simulationDepsFactory({
        env,
        supabase,
        persistenceRuntime,
        event: result.event,
        interpretation: result.interpretation,
        eventId: result.eventId,
        sourceId,
      });
      simulation = await orchestrateFn({
        event: result.event,
        interpretation: result.interpretation,
        eventId: result.eventId,
      }, dependencies);
    } catch (error) {
      console.warn('V1 simulation planning blocked:', error?.message || error);
      simulation = blockedSimulation();
    }

    const executionResult = result?.duplicate && allowDuplicateOrchestration
      ? { ...result, duplicate: false, replayedDuplicate: true }
      : result;
    const execution = await executionStageFn({
      env,
      supabase,
      persistenceRuntime,
      result: executionResult,
      simulation,
      executionDepsFactory,
      executeProductionFn,
      ...(tradingAccessControlResolver ? { tradingAccessControlResolver } : {}),
      ...(brokerExecutionControlResolver ? { brokerExecutionControlResolver } : {}),
    });

    const destinations = await destinationPromise;
    await journalLifecycle({ result, destinations, simulation, execution });
    return json({ ...result, destinations, simulation, ...(execution ? { execution } : {}) }, 200);
  } catch (error) {
    console.error('V1 event ingress failed:', error);
    return json({ ok: false, reason: 'V1_INGRESS_INTERNAL_ERROR' }, 500);
  }
}
