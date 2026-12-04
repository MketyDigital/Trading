import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductionBrokerTpProtectionRuntime } from '../src/execution/broker_tp_protection_production.js';

function queryResult(data) {
  const chain = {
    select() { return chain; }, eq() { return chain; },
    async maybeSingle() { return { data, error: null }; },
    upsert() { return chain; },
  };
  return chain;
}

test('broker TP production runtime records a stable event then invokes the existing orchestration and execution stages', async () => {
  const calls = { upserts: [], simulation: [], orchestrated: [], executed: [], observations: [] };
  const supabase = { from(table) {
    if (table === 'trading_events') {
      const q = queryResult(table === 'trading_events' && calls.upserts.length
        ? { id: 'persisted-tp-event' }
        : { id: 'source-event', source_connection_id: 'source-1', source_type: 'telegram', source_external_id: 'signal-1', external_event_id: 'signal-1', metadata: { provider_feed_id: 'feed-1' } });
      const originalUpsert = q.upsert;
      q.upsert = (body, options) => { calls.upserts.push({ body, options }); return originalUpsert.call(q); };
      return q;
    }
    if (table === 'source_connections') return queryResult({ id: 'source-1', source_instance_id: 'instance-1' });
    throw new Error(`unexpected table ${table}`);
  } };
  let sourceLookupCount = 0;
  const persistence = { supabase, async listBrokerTpProtectionCandidates() { return [{
    workspaceId: 'workspace-1', groupId: 'group-1', tradeAccountId: 'account-1', sourceEventId: 'signal-event-id',
    sourceInstanceId: 'instance-1', symbol: 'EURUSD', side: 'BUY', targetIndex: 1, legId: 'leg-1',
    brokerPositionId: '7001', lots: 0.1, takeProfit: 1.12, stopLoss: 1.1, groupCreatedAt: 1770000000000,
  }]; } };
  const runtime = createProductionBrokerTpProtectionRuntime({
    persistenceFactory: async () => persistence,
    executionDepsFactory: () => ({
      accountLoader: async () => ({ id: 'account-1', workspace_id: 'workspace-1', account_id: '123', platform: 'mt5',
        environment: 'demo', is_active: true, execution_enabled: true, safety_policy: { autoTpProtection: true } }),
      readBrokerPositionCloseStatus: async () => ({ accountId: '123', positionId: '7001', environment: 'demo', isLive: false,
        isOpen: false, initialLots: 0.1, closedLots: 0.1,
        deals: [{ dealId: 'deal-1', positionId: '7001', lots: 0.1, entry: 'OUT', reason: 'TP' }] }),
    }),
    simulationDepsFactory: async (input) => { calls.simulation.push(input); return { fake: true }; },
    orchestrateFn: async (input, deps) => { calls.orchestrated.push({ input, deps }); return { status: 'SIMULATED', accounts: [] }; },
    executionStageFn: async (input) => { calls.executed.push(input); return { status: 'SUCCEEDED' }; },
    clock: () => 1770000010000,
  });
  // The first source event lookup is the provenance read; the second result follows the upsert.
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    const chain = originalFrom(table);
    if (table === 'trading_events') {
      const originalMaybeSingle = chain.maybeSingle;
      chain.maybeSingle = async () => {
        sourceLookupCount++;
        if (sourceLookupCount === 1) return { data: { id: 'signal-event-id', source_connection_id: 'source-1', source_type: 'telegram', source_external_id: 'signal-1', external_event_id: 'signal-1', metadata: { provider_feed_id: 'feed-1' } }, error: null };
        return { data: { id: 'persisted-tp-event' }, error: null };
      };
      chain.upsert = (body, options) => { calls.upserts.push({ body, options }); return chain; };
      return chain;
    }
    return chain;
  };

  const stateStub = { async fetch(url, options) {
    calls.observations.push({ url: String(url), body: JSON.parse(options.body) });
    return Response.json({ outcome: 'APPLIED' });
  } };
  const result = await runtime({
    TRADE_STATE_INTERNAL_TOKEN: 'state-token',
    TRADE_STATE_NAMESPACE: { idFromName: (id) => id, get: () => stateStub },
  });
  assert.equal(result.confirmed, 1);
  assert.equal(result.applied, 1);
  assert.equal(calls.upserts.length, 1);
  assert.equal(calls.upserts[0].body.processing_status, 'MANAGEMENT');
  assert.equal(calls.upserts[0].body.canonical_intent.management.type, 'TARGET_HIT');
  assert.equal(calls.upserts[0].body.canonical_intent.management.targetIndex, 1);
  assert.equal(calls.simulation[0].sourceId, 'source-1');
  assert.equal(calls.orchestrated[0].input.interpretation.management.brokerPositionId, '7001');
  assert.equal(calls.executed[0].result.eventId, 'persisted-tp-event');
  assert.equal(calls.observations.length, 1);
  assert.match(calls.observations[0].url, /\/groups\/group-1\/legs\/leg-1\/broker-observation$/);
  assert.equal(calls.observations[0].body.status, 'TP_CONFIRMED');
  assert.deepEqual(calls.observations[0].body.dealIds, ['deal-1']);
});

test('storage runtime loads broker TP candidates without constructing Supabase persistence', async () => {
  let persistenceFactoryCalls = 0;
  const persistenceRuntime = {
    tradeState: { async listBrokerTpProtectionCandidates() { return []; } },
  };
  const runtime = createProductionBrokerTpProtectionRuntime({
    persistenceFactory: async () => { persistenceFactoryCalls += 1; throw new Error('Supabase must not be used'); },
  });

  const result = await runtime({}, { persistenceRuntime });

  assert.deepEqual(result, { status: 'ok', scanned: 0, confirmed: 0, applied: 0, skipped: 0, failed: 0 });
  assert.equal(persistenceFactoryCalls, 0);
});

test('opt-in production broker observation batching coalesces independent groups without extra DO fetches', async () => {
  const calls = [];
  const candidates = ['1', '2'].map(id => ({
    workspaceId: 'workspace-1', groupId: 'group-' + id, tradeAccountId: 'account-1',
    legId: 'leg-' + id, brokerPositionId: 'position-' + id, targetIndex: 1,
    symbol: 'EURUSD', side: 'BUY', lots: 0.1, stopLoss: 1.1, takeProfit: 1.12,
  }));
  const runtime = createProductionBrokerTpProtectionRuntime({
    persistenceFactory: async () => { throw new Error('unexpected legacy persistence'); },
    executionDepsFactory: () => ({
      accountLoader: async () => ({ id: 'account-1', workspace_id: 'workspace-1', account_id: '123', platform: 'mt5', environment: 'demo', is_active: true, execution_enabled: true }),
      readBrokerPositionCloseStatus: async ({ brokerPositionId }) => ({ accountId: '123', positionId: brokerPositionId, environment: 'demo', isLive: false, isOpen: true, deals: [] }),
      readBrokerPositionStatus: async ({ brokerPositionId }) => ({ accountId: '123', positionId: brokerPositionId, environment: 'demo', isLive: false, isOpen: true, symbol: 'EURUSD', side: 'BUY', stopLoss: 1.1, takeProfit: 1.12 }),
    }),
    clock: () => 1770000010000,
  });
  const env = {
    BROKER_OBSERVATION_BATCH_ENABLED: 'true', TRADE_STATE_INTERNAL_TOKEN: 'test-only',
    TRADE_STATE_NAMESPACE: { idFromName: x => x, get: () => ({ async fetch(url, options) {
      calls.push({ url, body: JSON.parse(options.body), headers: options.headers });
      return Response.json({ results: [{ outcome: 'APPLIED' }, { outcome: 'APPLIED' }] });
    } }) },
  };
  const result = await runtime(env, { persistenceRuntime: { tradeState: { listBrokerTpProtectionCandidates: async () => candidates } } });
  assert.equal(result.scanned, 2);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /broker-observations\/batch$/);
  assert.equal(calls[0].headers['x-mkety-workspace-id'], 'workspace-1');
  assert.deepEqual(calls[0].body.items.map(x => x.groupId).sort(), ['group-1', 'group-2']);
  assert.ok(calls[0].body.items.every(x => x.observation.status === 'NO_CHANGE'));
});

test('maintenance adapter refuses enabled controls and uses only the authenticated repair endpoint', async () => {
  const calls = [];
  let enabled = true;
  const runtime = createProductionBrokerTpProtectionRuntime({
    executionDepsFactory: () => ({
      accountLoader: async () => ({ id: 'account-1', workspace_id: 'workspace-1', account_id: '123', platform: 'mt5', environment: 'demo', is_active: true, execution_enabled: false }),
      readBrokerPositionCloseStatus: async () => ({ accountId: '123', serverName: 'Demo', positionId: '7001', environment: 'demo', isLive: false, isOpen: false,
        initialLots: 0.1, closedLots: 0.1, deals: [{ dealId: 'deal-1', positionId: '7001', lots: 0.1, entry: 'OUT', reason: 'SL' }] }),
    }),
    orchestrateFn: async () => { throw new Error('must not orchestrate'); },
    executionStageFn: async () => { throw new Error('must not execute'); },
    clock: () => 1770000010000,
  });
  const persistenceRuntime = { runtimeControls: { async getExecutionControls() {
    const control = { ok: true, enabled }; return { tradingAccess: control, brokerExecution: control, liveBrokerExecution: control };
  } }, tradeState: { async checkBrokerActivityRepairEligibility() { return { eligible: true }; }, async listBrokerTpProtectionCandidates(options) {
    assert.equal(options.repairMode, true);
    return [{ workspaceId: 'workspace-1', groupId: 'group-1', tradeAccountId: 'account-1', legId: 'leg-1', brokerPositionId: '7001', targetIndex: 1 }];
  } } };
  const env = { BROKER_ACTIVITY_RECONCILIATION_MODE: 'maintenance', BROKER_ACTIVITY_RECONCILIATION_DRAINED: 'true', TRADE_STATE_INTERNAL_TOKEN: 'test',
    TRADE_STATE_NAMESPACE: { idFromName: x => x, get: () => ({ async fetch(url, options) {
      calls.push({ url, body: JSON.parse(options.body) }); return Response.json({ outcome: 'APPLIED' });
    } }) } };
  assert.equal((await runtime(env, { persistenceRuntime })).status, 'blocked');
  assert.equal(calls.length, 0);
  enabled = false;
  const dryRun = await runtime(env, { persistenceRuntime });
  assert.equal(dryRun.repairEligible, 1);
  assert.equal(dryRun.reconciled, 0);
  assert.equal(calls.length, 0);
  const result = await runtime({ ...env, BROKER_ACTIVITY_RECONCILIATION_APPLY: 'true' }, { persistenceRuntime });
  assert.equal(result.reconciled, 1);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /reconcile-broker-activity$/);
  assert.equal(calls[0].body.snapshot.isOpen, false);
});
