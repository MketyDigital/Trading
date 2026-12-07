import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createTradingTradeStatePersistence } from '../src/persistence/trading_trade_state_repository.js';
import { applyTradingTradeStateReplicationEvent } from '../src/persistence/trading_trade_state_replication.js';
import { TradeStateNode } from '../src/state/trade_state_node.js';

class SqliteD1 {
  constructor(sqlite) { this.sqlite = sqlite; this.prepared = []; }
  prepare(sql) {
    this.prepared.push(sql);
    const state = { sql, values: [] };
    const api = {
      sql,
      bind(...values) { state.values = values; return api; },
      first() { return this.sqlite.prepare(state.sql).get(...state.values) || null; },
      all() { return { results: this.sqlite.prepare(state.sql).all(...state.values) }; },
      run() { const result = this.sqlite.prepare(state.sql).run(...state.values); return { meta: { changes: Number(result.changes) } }; },
    };
    api.first = api.first.bind(this);
    api.all = api.all.bind(this);
    api.run = api.run.bind(this);
    return api;
  }
  batch(statements) {
    this.sqlite.exec('BEGIN');
    try {
      const results = statements.map(statement => statement.run());
      this.sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }
}

function testStore({ failJournal = false } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../db/d1-migrations/0001_trading_storage_replication.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../db/d1-migrations/0002_trading_domain_schema.sql', import.meta.url), 'utf8'));
  sqlite.prepare(`UPDATE trading_storage_control SET writes_fenced=0 WHERE singleton_id=1`).run();
  sqlite.prepare(`INSERT INTO trading_workspace_access(id) VALUES ('workspace-1')`).run();
  sqlite.prepare(`INSERT INTO trade_accounts(id, workspace_id, account_label, platform, account_id, environment) VALUES ('account-1', 'workspace-1', 'Demo', 'mt5', '123', 'DEMO')`).run();
  const binding = new SqliteD1(sqlite);
  if (failJournal) {
    const originalBatch = binding.batch.bind(binding);
    binding.batch = statements => {
      const journalStatements = statements.slice(-2);
      assert.ok(journalStatements.some(statement => statement.sql.includes('INSERT INTO trading_replication_journal')));
      throw new Error('outbox unavailable');
    };
    binding.restoreBatch = originalBatch;
  }
  return { sqlite, binding, authority: { kind: 'd1', binding, authorityEpoch: 1 } };
}

const group = {
  id: 'signal-1:account-1', workspaceId: 'workspace-1', tradeAccountId: 'account-1',
  symbol: 'EURJPY', side: 'BUY', orderType: 'MARKET', status: 'OPEN', entry: { kind: 'PRICE', value: 160.25 },
  entryPrice: 160.25, stopLoss: 159.8, riskPlan: { logicalTakeProfits: [160.7, 161.1] },
  legs: [{ legId: 'signal-1:leg-1', targetIndex: 1, lots: 0.02, status: 'OPEN', brokerPositionId: 'position-1', takeProfit: 160.7, lifecycleTrackingEnabled: true }],
};

test('D1 trade state saves group, legs and passive outbox atomically, then hydrates the group', async () => {
  const setup = testStore();
  const store = createTradingTradeStatePersistence({ authority: setup.authority, idFactory: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
  await store.saveGroup(group);
  const saved = await store.loadGroup(group.workspaceId, group.id);
  assert.equal(saved.id, group.id);
  assert.equal(saved.legs[0].brokerPositionId, 'position-1');
  assert.equal(saved.legs[0].lifecycleTrackingEnabled, true);
  assert.deepEqual(saved.riskPlan.logicalTakeProfits, [160.7, 161.1]);
  const beforeActive = setup.binding.prepared.length;
  assert.equal((await store.loadActive(group.workspaceId)).length, 1);
  assert.equal(setup.binding.prepared.slice(beforeActive).filter(sql => sql.includes('FROM position_groups g LEFT JOIN position_legs')).length, 1);
  const candidates = await store.listBrokerTpProtectionCandidates({ pageSize: 10 });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].takeProfit, 160.7);
  const journal = setup.sqlite.prepare(`SELECT entity_type, payload_json FROM trading_replication_journal`).get();
  assert.equal(journal.entity_type, 'trade_state_group');
  assert.equal(JSON.parse(journal.payload_json).legs[0].broker_position_id, 'position-1');
  setup.sqlite.close();
});

test('broker candidate scan keeps an open fast leg whose TP is still missing', async () => {
  const setup = testStore();
  let sequence = 0;
  const store = createTradingTradeStatePersistence({ authority: setup.authority, idFactory: () => `aaaaaaaa-aaaa-4aaa-8aaa-${String(++sequence).padStart(12, '0')}` });
  await store.saveGroup({ ...group, legs: [
    { ...group.legs[0], takeProfit: null, stopLoss: null, targetIndex: 1, logicalTargetIndex: 1, brokerPositionId: 'fast-position' },
    { ...group.legs[0], legId: 'signal-1:leg-2', takeProfit: 161.1, targetIndex: 2, logicalTargetIndex: 2, brokerPositionId: 'tp-position' },
  ] });
  const candidates = await store.listBrokerTpProtectionCandidates({ pageSize: 10 });
  assert.equal(candidates[0].brokerPositionId, 'fast-position');
  assert.equal(candidates[0].takeProfit, null);
  setup.sqlite.close();
});

test('broker observation fast path updates one leg and journals it without rewriting the whole group', async () => {
  const setup = testStore();
  const store = createTradingTradeStatePersistence({ authority: setup.authority, idFactory: () => 'abababab-abab-4bab-8bab-abababababab' });
  await store.saveGroup(group);
  const applied = await store.recordBrokerObservation(group.workspaceId, group.id, group.legs[0].legId, {
    observedAt: 1_770_000_000_000, status: 'PROTECTION_CHANGED', sourceVersion: 'broker-v3', snapshotFingerprint: 'p1|1.105|1.2', dealIds: [], stopLoss: 1.105,
  });
  assert.deepEqual(applied, { outcome: 'APPLIED' });
  const row = setup.sqlite.prepare(`SELECT last_broker_observed_at, last_broker_status, last_broker_source_version, last_broker_snapshot_fingerprint, stop_loss, take_profit FROM position_legs`).get();
  assert.equal(row.last_broker_status, 'PROTECTION_CHANGED');
  assert.equal(row.last_broker_source_version, 'broker-v3');
  assert.equal(row.last_broker_snapshot_fingerprint, 'p1|1.105|1.2');
  assert.equal(Number(row.stop_loss), 1.105);
  const [candidate] = await store.listBrokerTpProtectionCandidates({ pageSize: 10 });
  assert.equal(candidate.lastBrokerStatus, 'PROTECTION_CHANGED');
  assert.equal(candidate.lastBrokerSourceVersion, 'broker-v3');
  assert.equal(candidate.lastBrokerSnapshotFingerprint, 'p1|1.105|1.2');
  const journalCount = setup.sqlite.prepare(`SELECT COUNT(*) AS n FROM trading_replication_journal`).get().n;
  assert.equal(journalCount, 2);
  const stale = await store.recordBrokerObservation(group.workspaceId, group.id, group.legs[0].legId, {
    observedAt: 1_769_999_999_000, status: 'FAILED', sourceVersion: 'older', snapshotFingerprint: 'old', dealIds: [],
  });
  assert.deepEqual(stale, { outcome: 'STALE' });
  assert.equal(setup.sqlite.prepare(`SELECT COUNT(*) AS n FROM trading_replication_journal`).get().n, 2);
  setup.sqlite.close();
});

test('unchanged broker snapshots advance the due cursor without replicating a no-change journal row', async () => {
  const setup = testStore();
  const store = createTradingTradeStatePersistence({ authority: setup.authority });
  await store.saveGroup(group);
  const before = setup.sqlite.prepare(`SELECT COUNT(*) AS n FROM trading_replication_journal`).get().n;
  const preparedBeforeObservation = setup.binding.prepared.length;
  await store.recordBrokerObservation(group.workspaceId, group.id, group.legs[0].legId, {
    observedAt: 1_770_000_000_000, status: 'PROTECTION_PENDING', snapshotFingerprint: 'p1|1.1|1.2', dealIds: [],
  });
  const observationStatements = setup.binding.prepared.slice(preparedBeforeObservation);
  assert.ok(observationStatements.some(sql => sql.includes('EXISTS (') && sql.includes('trading_storage_control')), 'the broker observation update remains guarded by D1 authority state');
  assert.ok(!observationStatements.some(sql => sql.includes('SELECT active_authority AS activeAuthority')), 'a successful guarded D1 update avoids a redundant standalone authority read');
  const after = setup.sqlite.prepare(`SELECT COUNT(*) AS n FROM trading_replication_journal`).get().n;
  const row = setup.sqlite.prepare(`SELECT last_broker_observed_at, last_broker_status FROM position_legs`).get();
  assert.equal(after, before);
  assert.equal(row.last_broker_status, 'PROTECTION_PENDING');
  assert.equal(row.last_broker_observed_at, '2026-02-02T02:40:00.000Z');
  setup.sqlite.close();
});

test('D1 trade state rolls back group and legs if outbox append fails', async () => {
  const setup = testStore({ failJournal: true });
  const store = createTradingTradeStatePersistence({ authority: setup.authority, idFactory: () => 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' });
  await assert.rejects(() => store.saveGroup(group), /outbox unavailable/);
  assert.equal(setup.sqlite.prepare(`SELECT COUNT(*) AS n FROM position_groups`).get().n, 0);
  assert.equal(setup.sqlite.prepare(`SELECT COUNT(*) AS n FROM position_legs`).get().n, 0);
  setup.sqlite.close();
});

test('D1 trade state updates the existing logical group and preserves broker evidence omitted by a stale save', async () => {
  const setup = testStore();
  let sequence = 0;
  const store = createTradingTradeStatePersistence({ authority: setup.authority, idFactory: () => `aaaaaaaa-aaaa-4aaa-8aaa-${String(++sequence).padStart(12, '0')}` });
  await store.saveGroup({ ...group, legs: [{ ...group.legs[0], lastBrokerObservedAt: 1_760_000_000_000, lastBrokerStatus: 'PARTIALLY_FILLED', lastBrokerSourceVersion: 'broker-v2' }] });
  await store.saveGroup(group);
  assert.equal(setup.sqlite.prepare(`SELECT COUNT(*) AS n FROM position_groups`).get().n, 1);
  assert.equal(setup.sqlite.prepare(`SELECT COUNT(*) AS n FROM position_legs`).get().n, 1);
  const row = setup.sqlite.prepare(`SELECT last_broker_status, last_broker_source_version FROM position_legs`).get();
  assert.equal(row.last_broker_status, 'PARTIALLY_FILLED');
  assert.equal(row.last_broker_source_version, 'broker-v2');
  assert.equal(setup.sqlite.prepare(`SELECT COUNT(*) AS n FROM trading_replication_journal`).get().n, 2);
  setup.sqlite.close();
});

test('D1 trade state refuses writes after the persisted authority is fenced', async () => {
  const setup = testStore();
  const store = createTradingTradeStatePersistence({ authority: setup.authority });
  setup.sqlite.prepare(`UPDATE trading_storage_control SET writes_fenced=1 WHERE singleton_id=1`).run();
  await assert.rejects(() => store.saveGroup(group), /write-fenced/);
  await assert.rejects(() => store.recordBrokerObservation(group.workspaceId, group.id, group.legs[0].legId, {
    observedAt: 1_770_000_000_000, status: 'PROTECTION_PENDING', snapshotFingerprint: 'p1|1.1|1.2', dealIds: [],
  }), /write-fenced/);
  assert.equal(setup.sqlite.prepare(`SELECT COUNT(*) AS n FROM position_groups`).get().n, 0);
  setup.sqlite.close();
});

test('D1 pending lifecycle query returns only explicitly tracked broker orders', async () => {
  const setup = testStore();
  const store = createTradingTradeStatePersistence({ authority: setup.authority, idFactory: () => 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' });
  await store.saveGroup({ ...group, status: 'PENDING', legs: [{ ...group.legs[0], status: 'PENDING', lifecycleTrackingEnabled: true, brokerOrderId: 'pending-1' }] });
  const orders = await store.listPendingOrderLifecycles();
  assert.equal(orders.length, 1);
  assert.equal(orders[0].brokerOrderId, 'pending-1');
  assert.equal(orders[0].groupId, group.id);
  setup.sqlite.close();
});

function postgresStore({ failJournal = false } = {}) {
  const calls = [];
  const db = {
    async query(sql, values = []) {
      calls.push({ sql, values, tx: false });
      if (sql.includes('FROM trading_storage.authority_control')) return { rows: [{ activeAuthority: 'postgres', authorityEpoch: 1, writesFenced: false }] };
      return { rows: [] };
    },
    async transaction(work) {
      const result = await work(async (sql, values = []) => {
        calls.push({ sql, values, tx: true });
        if (sql.includes('FROM trading_storage.authority_control')) return { rows: [{ active_authority: 'postgres', authority_epoch: 1, writes_fenced: false }] };
        if (sql.includes('UPDATE trading_storage.position_legs l SET')) return { rows: [{ id: 'leg-id' }] };
        if (sql.includes('INSERT INTO trading_storage.position_groups')) return { rows: [{ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }] };
        if (sql.includes('SELECT last_sequence')) return { rows: [{ last_sequence: 0 }] };
        if (sql.includes('SELECT direction, authority_epoch AS')) return { rows: [] };
        if (sql.includes('INSERT INTO trading_storage.replication_journal')) {
          if (failJournal) throw new Error('outbox unavailable');
          return { rows: [{ direction: values[0], authorityEpoch: values[1], sequence: values[2], idempotencyKey: values[3], entityType: values[4], entityId: values[5], operation: values[6], payloadJson: values[7], createdAt: values[8] }] };
        }
        return { rows: [] };
      });
      return result;
    },
  };
  return { db, calls, authority: { kind: 'postgres', binding: { connectionString: 'postgres://test' }, authorityEpoch: 1 } };
}

test('PostgreSQL trade state writes group, legs and outbox in one authority-locked transaction', async () => {
  const setup = postgresStore();
  const store = createTradingTradeStatePersistence({ authority: setup.authority, postgresDatabase: setup.db, idFactory: () => 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' });
  await store.saveGroup(group);
  const transactional = setup.calls.filter(call => call.tx);
  assert.ok(transactional.some(call => call.sql.includes('FOR SHARE')));
  assert.ok(transactional.some(call => call.sql.includes('INSERT INTO trading_storage.position_groups')));
  assert.ok(transactional.some(call => call.sql.includes('INSERT INTO trading_storage.position_legs')));
  assert.ok(transactional.some(call => call.sql.includes('INSERT INTO trading_storage.replication_journal')));
});

test('PostgreSQL trade state propagates an outbox error so the transaction rolls back', async () => {
  const setup = postgresStore({ failJournal: true });
  const store = createTradingTradeStatePersistence({ authority: setup.authority, postgresDatabase: setup.db });
  await assert.rejects(() => store.saveGroup(group), /outbox unavailable/);
  assert.ok(setup.calls.some(call => call.tx && call.sql.includes('INSERT INTO trading_storage.position_groups')));
});

test('PostgreSQL-origin trade state events apply idempotently to fenced passive D1 without creating a second outbox event', async () => {
  const setup = testStore();
  setup.sqlite.prepare(`UPDATE trading_storage_control SET active_authority='postgres', writes_fenced=1 WHERE singleton_id=1`).run();
  const event = {
    direction: 'postgres_to_d1', authorityEpoch: 1, entityType: 'trade_state_group',
    entityId: `${group.workspaceId}:${group.id}`, operation: 'upsert',
    payload: { group: { workspace_id: group.workspaceId, runtime_group_id: group.id, trade_account_id: group.tradeAccountId, canonical_symbol: group.symbol, side: group.side, order_type: group.orderType, entry: group.entry, stop_loss: group.stopLoss, status: group.status, risk_plan: group.riskPlan, policy_snapshot: {}, source_event_ids: [], incomplete: false, position_mode: 'HEDGED' },
      legs: [{ workspace_id: group.workspaceId, runtime_leg_id: 'signal-1:leg-1', target_index: 1, lots: 0.02, remaining_lots: 0.02, status: 'OPEN', broker_position_id: 'position-1', take_profit: 160.7, lifecycle_tracking_enabled: false }] },
  };
  const target = { kind: 'd1', binding: setup.binding, authorityEpoch: 1 };
  await applyTradingTradeStateReplicationEvent(event, { targetAuthority: target, idFactory: () => 'ffffffff-ffff-4fff-8fff-ffffffffffff' });
  await applyTradingTradeStateReplicationEvent(event, { targetAuthority: target, idFactory: () => 'ffffffff-ffff-4fff-8fff-ffffffffffff' });
  assert.equal(setup.sqlite.prepare(`SELECT COUNT(*) AS n FROM position_groups`).get().n, 1);
  assert.equal(setup.sqlite.prepare(`SELECT COUNT(*) AS n FROM position_legs`).get().n, 1);
  assert.equal(setup.sqlite.prepare(`SELECT COUNT(*) AS n FROM trading_replication_journal`).get().n, 0);
  setup.sqlite.close();
});

test('replication apply rejects stale epochs and events sent toward the active primary', async () => {
  const setup = testStore();
  const baseGroup = { workspace_id: 'workspace-1', runtime_group_id: 'group', canonical_symbol: 'EURJPY', side: 'BUY', order_type: 'MARKET' };
  const event = { authorityEpoch: 1, direction: 'd1_to_postgres', entityType: 'trade_state_group', entityId: 'workspace-1:group', operation: 'upsert', payload: { group: baseGroup, legs: [] } };
  await assert.rejects(() => applyTradingTradeStateReplicationEvent(event, { targetAuthority: setup.authority }), /target authority does not match/);
  setup.sqlite.prepare(`UPDATE trading_storage_control SET active_authority='postgres', authority_epoch=2 WHERE singleton_id=1`).run();
  const reverse = { ...event, authorityEpoch: 2, direction: 'postgres_to_d1', entityId: 'workspace-1:group' };
  await assert.rejects(() => applyTradingTradeStateReplicationEvent(reverse, { targetAuthority: { ...setup.authority, authorityEpoch: 1 } }), /authority epoch/);
  setup.sqlite.close();
});

test('D1-origin trade state events apply in one transaction to the passive PostgreSQL target', async () => {
  const calls = [];
  const db = {
    async transaction(work) {
      return work(async (sql, values = []) => {
        calls.push({ sql, values });
        if (sql.includes('FROM trading_storage.authority_control')) return { rows: [{ active_authority: 'd1', authority_epoch: 1 }] };
        if (sql.includes('INSERT INTO trading_storage.position_groups')) return { rows: [{ id: 'abababab-abab-4bab-8bab-abababababab' }] };
        return { rows: [] };
      });
    },
  };
  const event = {
    direction: 'd1_to_postgres', authorityEpoch: 1, entityType: 'trade_state_group',
    entityId: `${group.workspaceId}:${group.id}`, operation: 'upsert',
    payload: { group: { workspace_id: group.workspaceId, runtime_group_id: group.id, trade_account_id: group.tradeAccountId, canonical_symbol: group.symbol, side: group.side, order_type: group.orderType },
      legs: [{ workspace_id: group.workspaceId, runtime_leg_id: 'leg-1', target_index: 1, lots: 0.02, status: 'OPEN' }] },
  };
  const result = await applyTradingTradeStateReplicationEvent(event, { targetAuthority: { kind: 'postgres', binding: { connectionString: 'postgres://test' }, authorityEpoch: 1 }, postgresDatabase: db });
  assert.equal(result.applied, true);
  assert.ok(calls.some(call => call.sql.includes('INSERT INTO trading_storage.position_groups')));
  assert.ok(calls.some(call => call.sql.includes('INSERT INTO trading_storage.position_legs')));
  assert.ok(!calls.some(call => call.sql.includes('replication_journal')));
});

test('PostgreSQL observation writes explicit SL/TP changes and mirrors the same patch in the outbox', async () => {
  const setup = postgresStore();
  const store = createTradingTradeStatePersistence({ authority: setup.authority, postgresDatabase: setup.db });
  for (const observation of [
    { stopLoss: 1.105 },
    { takeProfit: null },
    { stopLoss: null, takeProfit: 1.125, dealIds: ['deal-1'] },
  ]) {
    setup.calls.length = 0;
    const result = await store.recordBrokerObservation(group.workspaceId, group.id, group.legs[0].legId, {
      observedAt: 1_770_000_000_000, status: 'PROTECTION_SYNCED', ...observation,
    });
    assert.deepEqual(result, { outcome: 'APPLIED' });
    const update = setup.calls.find(call => call.sql.includes('UPDATE trading_storage.position_legs l SET'));
    assert.ok(update?.tx);
    for (const [field, key] of [['stop_loss', 'stopLoss'], ['take_profit', 'takeProfit']]) {
      const match = update.sql.match(new RegExp(field + ' = \\$([0-9]+)'));
      assert.equal(Boolean(match), Object.hasOwn(observation, key));
      if (match) assert.equal(update.values[Number(match[1]) - 1], observation[key]);
    }
    assert.deepEqual(update.values.slice(-4), [group.workspaceId, group.id, group.legs[0].legId, '2026-02-02T02:40:00.000Z']);
    assert.ok(update.sql.includes('last_broker_observed_at < $'+update.values.length));
    assert.ok(setup.calls.some(call => call.tx && call.sql.includes('INSERT INTO trading_storage.replication_journal')));
  }
});

test('D1 maintenance repair guard blocks enabled controls, identity drift, shared positions, followers and unsettled deliveries', async () => {
  const setup = testStore();
  setup.sqlite.exec(readFileSync(new URL('../db/d1-migrations/0004_account_followers.sql', import.meta.url), 'utf8'));
  setup.sqlite.exec("UPDATE trade_accounts SET server_name='Demo' WHERE id='account-1'");
  const store = createTradingTradeStatePersistence({ authority: setup.authority });
  await store.saveGroup(group);
  const proof = { accountId: '123', serverName: 'Demo', environment: 'demo', isLive: false };
  const check = (snapshot = proof) => store.checkBrokerActivityRepairEligibility(group.workspaceId, group.id, group.legs[0].legId, group.tradeAccountId, 'position-1', snapshot);
  setup.sqlite.exec("UPDATE trading_runtime_controls SET enabled=1 WHERE control_key='broker_execution_enabled'");
  assert.equal((await check()).reason, 'MAINTENANCE_CONTROLS_NOT_DISABLED');
  setup.sqlite.exec("UPDATE trading_runtime_controls SET enabled=0");
  assert.equal((await check({ ...proof, serverName: 'Wrong' })).reason, 'BROKER_IDENTITY_UNVERIFIED');
  assert.deepEqual(await check(), { eligible: true });
  await store.saveGroup({ ...group, id: 'other-group', legs: [{ ...group.legs[0], legId: 'other-leg' }] });
  assert.equal((await check()).reason, 'POSITION_BINDING_NOT_UNIQUE');
  setup.sqlite.exec("DELETE FROM position_legs WHERE runtime_leg_id='other-leg'");
  setup.sqlite.exec("INSERT INTO trade_accounts(id,workspace_id,account_label,platform,account_id,environment) VALUES ('follower','workspace-1','Follower','mt5','456','DEMO')");
  setup.sqlite.exec("INSERT INTO trading_account_followers(id,workspace_id,follower_account_id,parent_account_id,enabled) VALUES ('link','workspace-1','follower','account-1',0)");
  assert.equal((await check()).reason, 'FOLLOWER_REVIEW_REQUIRED');
  setup.sqlite.exec("DELETE FROM trading_account_followers");
  setup.sqlite.exec("INSERT INTO destination_deliveries(id,workspace_id,destination_type,idempotency_key,status) VALUES ('delivery','workspace-1','mt5','key','PENDING')");
  assert.equal((await check()).reason, 'DELIVERY_REVIEW_REQUIRED');
  setup.sqlite.exec("UPDATE destination_deliveries SET status='FAILED',failure_class='TERMINAL'");
  assert.deepEqual(await check(), { eligible: true });
  setup.sqlite.close();
});

test('maintenance candidate pages rotate past blocked candidates independently of normal due filtering', async () => {
  const setup = testStore();
  const store = createTradingTradeStatePersistence({ authority: setup.authority });
  await store.saveGroup(group);
  await store.saveGroup({ ...group, id: 'other-group', legs: [{ ...group.legs[0], legId: 'other-leg', brokerPositionId: 'position-2' }] });
  const first = await store.listBrokerTpProtectionCandidates({ pageSize: 1, pageSeed: 0, repairMode: true });
  const second = await store.listBrokerTpProtectionCandidates({ pageSize: 1, pageSeed: 1, repairMode: true });
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.notEqual(first[0].brokerPositionId, second[0].brokerPositionId);
  setup.sqlite.close();
});

test('D1 maintenance DO route persists exact closure and outbox without touching sibling or delivery history', async () => {
  const setup = testStore();
  setup.sqlite.exec(readFileSync(new URL('../db/d1-migrations/0004_account_followers.sql', import.meta.url), 'utf8'));
  setup.sqlite.exec("UPDATE trade_accounts SET server_name='Demo' WHERE id='account-1'");
  setup.sqlite.exec("UPDATE trading_runtime_controls SET enabled=0");
  setup.sqlite.exec("INSERT INTO destination_deliveries(id,workspace_id,destination_type,idempotency_key,status,failure_class) VALUES ('historic','workspace-1','mt5','old-key','FAILED','TERMINAL')");
  const store = createTradingTradeStatePersistence({ authority: setup.authority });
  const observedAt = Date.now();
  await store.saveGroup({ ...group, createdAt: observedAt - 10000, updatedAt: observedAt - 5000,
    legs: [{ ...group.legs[0], executedLots: 0.02 }, { ...group.legs[0], legId: 'sibling', targetIndex: 2, brokerPositionId: 'position-2' }] });
  const data = new Map();
  const state = { storage: { async get(k) { return data.get(k); }, async put(k,v) { data.set(k,structuredClone(v)); },
    async list({ prefix = '' } = {}) { return new Map([...data].filter(([k]) => k.startsWith(prefix))); } } };
  const env = { DB: setup.binding, TRADING_STORAGE_RUNTIME_ENABLED: 'true', TRADING_STORAGE_AUTHORITY: 'd1', TRADING_STORAGE_AUTHORITY_EPOCH: '1',
    TRADE_STATE_INTERNAL_TOKEN: 'test-only', BROKER_ACTIVITY_RECONCILIATION_MODE: 'maintenance', BROKER_ACTIVITY_RECONCILIATION_DRAINED: 'true' };
  const proof = { tradeAccountId: group.tradeAccountId, brokerPositionId: 'position-1', observedAt,
    snapshot: { accountId: '123', serverName: 'Demo', environment: 'demo', isLive: false, positionId: 'position-1', isOpen: false,
      initialLots: 0.02, closedLots: 0.02, deals: [{ dealId: 'exit-1', positionId: 'position-1', lots: 0.02, entry: 'OUT', reason: 'SL' }] } };
  const request = (token = 'test-only') => new Request('https://state.internal/groups/' + encodeURIComponent(group.id) + '/legs/' + encodeURIComponent(group.legs[0].legId) + '/reconcile-broker-activity', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-mkety-internal-token': token, 'x-mkety-workspace-id': group.workspaceId }, body: JSON.stringify(proof),
  });
  const disabled = new TradeStateNode(state, env);
  assert.equal((await disabled.fetch(request())).status, 403);
  const node = new TradeStateNode(state, { ...env, BROKER_ACTIVITY_RECONCILIATION_APPLY: 'true' });
  assert.equal((await node.fetch(request('wrong'))).status, 401);
  const before = setup.sqlite.prepare("SELECT COUNT(*) AS n FROM trading_replication_journal").get().n;
  const res = await node.fetch(request());
  assert.equal(res.status, 200);
  assert.equal((await res.json()).outcome, 'APPLIED');
  const saved = await store.loadGroup(group.workspaceId, group.id);
  assert.equal(saved.status, 'OPEN');
  assert.equal(saved.legs[0].status, 'CLOSED');
  assert.equal(saved.legs[0].lots, 0);
  assert.equal(saved.legs[0].executedLots, 0.02);
  assert.equal(saved.legs[1].status, 'OPEN');
  assert.equal(saved.legs[1].lots, 0.02);
  assert.equal(setup.sqlite.prepare("SELECT COUNT(*) AS n FROM trading_replication_journal").get().n, before + 1);
  assert.equal(setup.sqlite.prepare("SELECT status FROM destination_deliveries WHERE id='historic'").get().status, 'FAILED');
  setup.sqlite.close();
});

test('historical closure discovery is evidence-based, tenant scoped, read only and paginated', async () => {
  const setup = testStore();
  const store = createTradingTradeStatePersistence({ authority: setup.authority });
  const legs = [
    { ...group.legs[0], lastBrokerObservedAt: 1770000000000, lastBrokerStatus: 'ACTIVITY_CONFIRMED', lastBrokerSourceVersion: 'STOP_LOSS' },
    { ...group.legs[0], legId: 'manual', targetIndex: 2, brokerPositionId: 'p2', lastBrokerObservedAt: 1770000001000, lastBrokerStatus: 'ACTIVITY_CONFIRMED', lastBrokerSourceVersion: 'MANUAL' },
    { ...group.legs[0], legId: 'partial', targetIndex: 3, brokerPositionId: 'p3', lastBrokerObservedAt: 1770000002000, lastBrokerStatus: 'ACTIVITY_CONFIRMED', lastBrokerSourceVersion: 'PARTIAL_MANUAL' },
    { ...group.legs[0], legId: 'old-open', targetIndex: 4, brokerPositionId: 'p4' },
    { ...group.legs[0], legId: 'closed', targetIndex: 5, brokerPositionId: 'p5', status: 'CLOSED', lastBrokerObservedAt: 1770000000000, lastBrokerStatus: 'ACTIVITY_CONFIRMED', lastBrokerSourceVersion: 'STOP_LOSS' },
  ];
  await store.saveGroup({ ...group, createdAt: Date.now(), updatedAt: Date.now(), legs });
  const before = setup.sqlite.prepare('SELECT COUNT(*) AS n FROM trading_replication_journal').get().n;
  const first = await store.listHistoricalClosureCandidates({ workspaceId: group.workspaceId, pageSize: 1 });
  const second = await store.listHistoricalClosureCandidates({ workspaceId: group.workspaceId, pageSize: 1, afterId: first.nextCursor });
  const end = await store.listHistoricalClosureCandidates({ workspaceId: group.workspaceId, pageSize: 1, afterId: second.nextCursor });
  assert.deepEqual([...first.candidates,...second.candidates].map(r=>r.broker_position_id).sort(),['p2','position-1']);
  assert.equal(end.candidates.length,0);
  assert.equal((await store.listHistoricalClosureCandidates({ workspaceId:'other' })).candidates.length,0);
  assert.equal(setup.sqlite.prepare('SELECT COUNT(*) AS n FROM trading_replication_journal').get().n,before);
  assert.equal(setup.sqlite.prepare("SELECT COUNT(*) AS n FROM position_legs WHERE status='OPEN'").get().n,4);
  setup.sqlite.close();
});

test('D1 authoritative terminal proof survives stale group and observation writes atomically', async () => {
  const setup=testStore(), store=createTradingTradeStatePersistence({authority:setup.authority});
  const at=Date.now();
  const original={...group,updatedAt:at-1000,legs:[...group.legs,{...group.legs[0],legId:'sibling',targetIndex:2,brokerPositionId:'p2'}]};
  await store.saveGroup(original);
  const final={...original,updatedAt:at,legs:[{...original.legs[0],status:'CLOSED',lots:0,closedAt:at,lastBrokerObservedAt:at,lastBrokerStatus:'CLOSURE_RECONCILED',lastBrokerSourceVersion:'FULL_BROKER_CLOSE_EVIDENCE',brokerDealIds:['exit']},original.legs[1]]};
  await store.saveGroup(final);
  const before=setup.sqlite.prepare('SELECT COUNT(*) n FROM trading_replication_journal').get().n;
  await assert.rejects(store.saveGroup({...original,updatedAt:at+1000,status:'CLOSED'}),/RECONCILED_TERMINAL_LEG_CONFLICT/);
  assert.equal((await store.recordBrokerObservation(group.workspaceId,group.id,group.legs[0].legId,{observedAt:at+2000,status:'ACTIVITY_CONFIRMED',dealIds:['wrong']})).outcome,'STALE');
  const saved=await store.loadGroup(group.workspaceId,group.id);
  assert.equal(saved.status,'OPEN');assert.equal(saved.legs[0].status,'CLOSED');assert.equal(saved.legs[0].lots,0);assert.deepEqual(saved.legs[0].brokerDealIds,['exit']);
  assert.equal(setup.sqlite.prepare('SELECT COUNT(*) n FROM trading_replication_journal').get().n,before);
  await store.saveGroup({...saved,updatedAt:at+3000,legs:[saved.legs[0],{...saved.legs[1],stopLoss:159.9}]});
  assert.equal(Number((await store.loadGroup(group.workspaceId,group.id)).legs[1].stopLoss),159.9);
  setup.sqlite.close();
});

test('PostgreSQL stale whole-group save fails before rewriting legs or appending outbox', async () => {
  const calls=[];
  const db={async transaction(fn){return fn(async(sql,values)=>{calls.push(sql);
    if(sql.includes('authority_control'))return{rows:[{active_authority:'postgres',authority_epoch:1,writes_fenced:false}]};
    if(sql.includes('INSERT INTO trading_storage.position_groups'))return{rows:[{id:'group-db'}]};
    if(sql.includes("last_broker_status='CLOSURE_RECONCILED') OR substr"))return{rows:[{runtime_leg_id:group.legs[0].legId,broker_position_id:'position-1',last_broker_observed_at:new Date(),closed_at:new Date(),last_broker_source_version:'FULL_BROKER_CLOSE_EVIDENCE',broker_deal_ids:['exit']}]};
    throw Error('unexpected query');
  });}};
  const store=createTradingTradeStatePersistence({authority:{kind:'postgres',authorityEpoch:1},postgresDatabase:db});
  await assert.rejects(store.saveGroup(group),/RECONCILED_TERMINAL_LEG_CONFLICT/);
  assert.equal(calls.some(sql=>sql.includes('INSERT INTO trading_storage.position_legs')),false);
  assert.equal(calls.some(sql=>sql.includes('INSERT INTO trading_storage.replication_journal')),false);
});

test('conditional D1 repair detects sibling observation changes and leaves journal and state unchanged',async()=>{
  const setup=testStore(),store=createTradingTradeStatePersistence({authority:setup.authority});
  const at=Date.now();
  await store.saveGroup({...group,updatedAt:at-1000,legs:[...group.legs,{...group.legs[0],legId:'sibling',targetIndex:2,brokerPositionId:'p2'}]});
  const snapshot=await store.loadGroupForRepair(group.workspaceId,group.id);
  assert.equal(snapshot.group.legs.length,2);
  const close=g=>({...g,updatedAt:at+1000,legs:g.legs.map((l,i)=>i?l:{...l,status:'CLOSED',lots:0,closedAt:at+1000,lastBrokerObservedAt:at+1000,lastBrokerStatus:'CLOSURE_RECONCILED',lastBrokerSourceVersion:'FULL_BROKER_CLOSE_EVIDENCE',brokerDealIds:['exit']})});
  await store.recordBrokerObservation(group.workspaceId,group.id,'sibling',{observedAt:at,status:'NO_CHANGE',snapshotFingerprint:'p2'});
  const before=setup.sqlite.prepare('SELECT COUNT(*) n FROM trading_replication_journal').get().n;
  await assert.rejects(store.saveGroup(close(snapshot.group),{expectedVersion:snapshot.version}),/TRADE_STATE_REPAIR_VERSION_CONFLICT/);
  assert.equal((await store.loadGroup(group.workspaceId,group.id)).legs[0].status,'OPEN');
  assert.equal(setup.sqlite.prepare('SELECT COUNT(*) n FROM trading_replication_journal').get().n,before);
  const fresh=await store.loadGroupForRepair(group.workspaceId,group.id);
  await store.saveGroup(close(fresh.group),{expectedVersion:fresh.version});
  const saved=await store.loadGroup(group.workspaceId,group.id);
  assert.equal(saved.legs[0].status,'CLOSED');assert.equal(saved.legs[1].lastBrokerSnapshotFingerprint,'p2');
  assert.equal(setup.sqlite.prepare('SELECT COUNT(*) n FROM trading_replication_journal').get().n,before+1);
  await assert.rejects(store.saveGroup(close(fresh.group),{expectedVersion:fresh.version}),/TRADE_STATE_REPAIR_VERSION_CONFLICT/);
  setup.sqlite.close();
});

test('online MT5 standalone closure uses broker proof without disabling runtime controls or affecting other accounts', async()=>{
  const setup=testStore();
  setup.sqlite.exec(readFileSync(new URL('../db/d1-migrations/0004_account_followers.sql',import.meta.url),'utf8'));
  setup.sqlite.exec("UPDATE trade_accounts SET server_name='Demo' WHERE id='account-1'");
  setup.sqlite.exec("UPDATE trading_runtime_controls SET enabled=1");
  setup.sqlite.exec("INSERT INTO destination_deliveries(id,workspace_id,destination_type,destination_ref,idempotency_key,status) VALUES('other','workspace-1','mt5','trade-account:other','other-key','PENDING')");
  const store=createTradingTradeStatePersistence({authority:setup.authority});
  const at=Date.now();
  await store.saveGroup({...group,updatedAt:at-1000,legs:[{...group.legs[0],executedLots:0.02}]});
  const snapshot={positionId:'position-1',accountId:'123',serverName:'Demo',environment:'demo',isLive:false,isOpen:false,initialLots:0.02,closedLots:0.02,deals:[{dealId:'exit',positionId:'position-1',lots:0.02,entry:'OUT',reason:'SL'}]};
  const check=()=>store.checkOnlineBrokerClosureEligibility(group.workspaceId,group.id,group.legs[0].legId,group.tradeAccountId,'position-1',snapshot);
  assert.equal((await check()).eligible,true);
  for(const bad of [{...snapshot,closedLots:0.01},{...snapshot,deals:[{...snapshot.deals[0],lots:0.01}]},{...snapshot,deals:[{...snapshot.deals[0],reason:'TP'}]},{...snapshot,deals:[{...snapshot.deals[0],positionId:'foreign'}]}]){
    assert.equal((await store.checkOnlineBrokerClosureEligibility(group.workspaceId,group.id,group.legs[0].legId,group.tradeAccountId,'position-1',bad)).eligible,false);
  }
  const versioned=await store.loadGroupForRepair(group.workspaceId,group.id);
  const next={...versioned.group,status:'CLOSED',updatedAt:at,legs:[{...versioned.group.legs[0],status:'CLOSED',lots:0,closedAt:at,lastBrokerObservedAt:at,lastBrokerStatus:'CLOSURE_RECONCILED',lastBrokerSourceVersion:'FULL_BROKER_CLOSE_EVIDENCE',brokerDealIds:['exit']}]};
  const opts={expectedVersion:versioned.version,onlineRepair:{legId:group.legs[0].legId,brokerPositionId:'position-1',snapshot}};
  setup.sqlite.exec("UPDATE destination_deliveries SET destination_ref='trade-account:account-1' WHERE id='other'");
  assert.equal((await check()).eligible,false);
  await assert.rejects(store.saveGroup(next,opts),/TRADE_STATE_REPAIR_VERSION_CONFLICT/);
  assert.equal((await store.loadGroup(group.workspaceId,group.id)).status,'OPEN');
  setup.sqlite.exec("UPDATE destination_deliveries SET destination_ref='trade-account:other' WHERE id='other'");
  await store.saveGroup(next,opts);
  assert.equal((await store.loadGroup(group.workspaceId,group.id)).status,'CLOSED');
  assert.equal(setup.sqlite.prepare("SELECT status FROM destination_deliveries WHERE id='other'").get().status,'PENDING');
  assert.equal(setup.sqlite.prepare("SELECT COUNT(*) n FROM trading_runtime_controls WHERE enabled=0").get().n,0);
  setup.sqlite.close();
});

test('online DO repair keeps normal controls and sibling writes intact, and replay cannot issue a second mutation',async()=>{
  const setup=testStore();
  setup.sqlite.exec(readFileSync(new URL('../db/d1-migrations/0004_account_followers.sql',import.meta.url),'utf8'));
  setup.sqlite.exec("UPDATE trade_accounts SET server_name='Demo' WHERE id='account-1'");
  setup.sqlite.exec("UPDATE trading_runtime_controls SET enabled=1 WHERE control_key<>'live_broker_execution_enabled'");
  const controls=setup.sqlite.prepare("SELECT control_key,enabled FROM trading_runtime_controls ORDER BY control_key").all();
  const store=createTradingTradeStatePersistence({authority:setup.authority});
  const at=Date.now();
  await store.saveGroup({...group,createdAt:at-10000,updatedAt:at-1000,legs:[{...group.legs[0],executedLots:0.02},{...group.legs[0],legId:'sibling',targetIndex:2,brokerPositionId:'p2'}]});
  const data=new Map();
  const state={storage:{async get(k){return structuredClone(data.get(k));},async put(k,v){data.set(k,structuredClone(v));},async list({prefix=''}={}){return new Map([...data].filter(([k])=>k.startsWith(prefix)));}}};
  const env={DB:setup.binding,TRADING_STORAGE_RUNTIME_ENABLED:'true',TRADING_STORAGE_AUTHORITY:'d1',TRADING_STORAGE_AUTHORITY_EPOCH:'1',TRADE_STATE_INTERNAL_TOKEN:'test-only',BROKER_ACTIVITY_ONLINE_RECONCILIATION_ENABLED:'true'};
  const payload={tradeAccountId:group.tradeAccountId,brokerPositionId:'position-1',observedAt:at,snapshot:{accountId:'123',serverName:'Demo',environment:'demo',isLive:false,positionId:'position-1',isOpen:false,initialLots:0.02,closedLots:0.02,deals:[{dealId:'exit',positionId:'position-1',lots:0.02,entry:'OUT',reason:'SL'}]}};
  const request=(legId,suffix,body)=>new Request('https://state.internal/groups/'+encodeURIComponent(group.id)+'/legs/'+encodeURIComponent(legId)+'/'+suffix,{method:'POST',headers:{'content-type':'application/json','x-mkety-internal-token':'test-only','x-mkety-workspace-id':group.workspaceId},body:JSON.stringify(body)});
  const shadow=new TradeStateNode(state,env);
  assert.equal((await shadow.fetch(request(group.legs[0].legId,'reconcile-broker-activity',payload))).status,403);
  const node=new TradeStateNode(state,{...env,BROKER_ACTIVITY_ONLINE_RECONCILIATION_APPLY:'true'});
  const before=setup.sqlite.prepare('SELECT COUNT(*) n FROM trading_replication_journal').get().n;
  const [repair,bind]=await Promise.all([node.fetch(request(group.legs[0].legId,'reconcile-broker-activity',payload)),
    node.fetch(request('sibling','execution',{actionType:'MODIFY_POSITION',stopLoss:159.9,nowMs:at+200}))]);
  assert.equal((await repair.json()).outcome,'APPLIED');assert.equal(bind.status,200);
  const saved=await store.loadGroup(group.workspaceId,group.id);
  assert.equal(saved.legs[0].status,'CLOSED');assert.equal(saved.legs[0].lots,0);
  assert.equal(saved.legs[1].status,'OPEN');assert.equal(Number(saved.legs[1].stopLoss),159.9);
  assert.equal((await (await node.fetch(request(group.legs[0].legId,'reconcile-broker-activity',payload))).json()).outcome,'UNCHANGED');
  assert.equal(setup.sqlite.prepare('SELECT COUNT(*) n FROM trading_replication_journal').get().n,before+2);
  assert.deepEqual(setup.sqlite.prepare("SELECT control_key,enabled FROM trading_runtime_controls ORDER BY control_key").all(),controls);
  setup.sqlite.close();
});

test('owner historical manifest enumerates exact open legs only, with stable cursor and no writes',async()=>{
 const setup=testStore(),store=createTradingTradeStatePersistence({authority:setup.authority});
 await store.saveGroup({...group,legs:[group.legs[0],{...group.legs[0],legId:'old-open',targetIndex:2,brokerPositionId:'p2'},{...group.legs[0],legId:'pending',targetIndex:3,status:'PENDING',brokerPositionId:null,brokerOrderId:'o1'},{...group.legs[0],legId:'closed',targetIndex:4,status:'CLOSED',brokerPositionId:'p4'}]});
 const before=setup.sqlite.prepare('SELECT COUNT(*) n FROM trading_replication_journal').get().n;
 const a=await store.listHistoricalRepairManifestPage({pageSize:1}),b=await store.listHistoricalRepairManifestPage({pageSize:1,afterId:a.nextCursor});
 assert.deepEqual([...a.candidates,...b.candidates].map(x=>x.brokerPositionId).sort(),['p2','position-1']);
 assert.equal((await store.listHistoricalRepairManifestPage({rowId:a.candidates[0].rowId})).candidates[0].legId,a.candidates[0].legId);
 assert.equal((await store.listHistoricalRepairManifestPage({afterId:b.nextCursor})).candidates.length,0);
 assert.equal(setup.sqlite.prepare('SELECT COUNT(*) n FROM trading_replication_journal').get().n,before);
 setup.sqlite.close();
});

test('one-time historical DO route is separate from normal scheduler flag and preserves active sibling and controls',async()=>{
 const setup=testStore();
 setup.sqlite.exec(readFileSync(new URL('../db/d1-migrations/0004_account_followers.sql',import.meta.url),'utf8'));
 setup.sqlite.exec("UPDATE trade_accounts SET server_name='Demo' WHERE id='account-1'");
 setup.sqlite.exec("UPDATE trading_runtime_controls SET enabled=1");
 const controls=setup.sqlite.prepare("SELECT control_key,enabled FROM trading_runtime_controls ORDER BY control_key").all();
 const store=createTradingTradeStatePersistence({authority:setup.authority}),at=Date.now();
 await store.saveGroup({...group,createdAt:at-10000,updatedAt:at-1000,legs:[{...group.legs[0],executedLots:0.02},{...group.legs[0],legId:'sibling',targetIndex:2,brokerPositionId:'p2'}]});
 const data=new Map(),state={storage:{async get(k){return structuredClone(data.get(k));},async put(k,v){data.set(k,structuredClone(v));},async list({prefix=''}={}){return new Map([...data].filter(([k])=>k.startsWith(prefix)));}}};
 const env={DB:setup.binding,TRADING_STORAGE_RUNTIME_ENABLED:'true',TRADING_STORAGE_AUTHORITY:'d1',TRADING_STORAGE_AUTHORITY_EPOCH:'1',TRADE_STATE_INTERNAL_TOKEN:'test-only',BROKER_ACTIVITY_ONLINE_RECONCILIATION_ENABLED:'false',BROKER_ACTIVITY_ONLINE_RECONCILIATION_APPLY:'false'};
 const payload={tradeAccountId:group.tradeAccountId,brokerPositionId:'position-1',observedAt:at,snapshot:{accountId:'123',serverName:'Demo',environment:'demo',isLive:false,positionId:'position-1',isOpen:false,initialLots:0.02,closedLots:0.02,deals:[{dealId:'exit',positionId:'position-1',lots:0.02,entry:'OUT',reason:'SL'}]}};
 const request=(legId,suffix,body)=>new Request('https://state.internal/groups/'+encodeURIComponent(group.id)+'/legs/'+encodeURIComponent(legId)+'/'+suffix,{method:'POST',headers:{'content-type':'application/json','x-mkety-internal-token':'test-only','x-mkety-workspace-id':group.workspaceId},body:JSON.stringify(body)});
 const disabled=new TradeStateNode(state,env);
 assert.equal((await disabled.fetch(request(group.legs[0].legId,'reconcile-historical-closure',payload))).status,403);
 const node=new TradeStateNode(state,{...env,BROKER_ACTIVITY_HISTORICAL_REPAIR_ENABLED:'true'});
 assert.equal((await node.fetch(request(group.legs[0].legId,'reconcile-broker-activity',payload))).status,403);
 const [repair,bind]=await Promise.all([node.fetch(request(group.legs[0].legId,'reconcile-historical-closure',payload)),node.fetch(request('sibling','execution',{actionType:'MODIFY_POSITION',stopLoss:159.9,nowMs:at+200}))]);
 assert.equal((await repair.json()).outcome,'APPLIED');assert.equal(bind.status,200);
 const saved=await store.loadGroup(group.workspaceId,group.id);
 assert.equal(saved.legs[0].status,'CLOSED');assert.equal(saved.legs[1].status,'OPEN');assert.equal(Number(saved.legs[1].stopLoss),159.9);
 assert.deepEqual(setup.sqlite.prepare("SELECT control_key,enabled FROM trading_runtime_controls ORDER BY control_key").all(),controls);
 setup.sqlite.close();
});

test('owner retirement protects exact tickets, preserves broker evidence, pending orders and stale writes',async()=>{
 const setup=testStore(),store=createTradingTradeStatePersistence({authority:setup.authority}),at=Date.now()-10000;
 const original={...group,createdAt:at,updatedAt:at,legs:[
  {...group.legs[0],brokerPositionId:'keep',lots:0.18},
  {...group.legs[0],legId:'stale-open',targetIndex:2,brokerPositionId:'old',executedLots:0.02,lastBrokerObservedAt:at,lastBrokerStatus:'ACTIVITY_CONFIRMED',brokerDealIds:['prior']},
  {...group.legs[0],legId:'stale-pending',targetIndex:3,status:'PENDING',brokerPositionId:null,brokerOrderId:'old-order'},
  {...group.legs[0],legId:'keep-pending',targetIndex:4,status:'PENDING',brokerPositionId:null,brokerOrderId:'keep-order'}
 ]};
 await store.saveGroup(original);
 const cache=new Map(), state={storage:{async get(k){return structuredClone(cache.get(k));},async put(k,v){cache.set(k,structuredClone(v));},async list({prefix=''}={}){return new Map([...cache].filter(([k])=>k.startsWith(prefix)));}}};
 const env={DB:setup.binding,TRADING_STORAGE_RUNTIME_ENABLED:'true',TRADING_STORAGE_AUTHORITY:'d1',TRADING_STORAGE_AUTHORITY_EPOCH:'1',TRADE_STATE_INTERNAL_TOKEN:'fixture',OWNER_STATE_RETIREMENT_ENABLED:'true'};
 const node=new TradeStateNode(state,env);
 const manifest=original.legs.slice(1,3).map(l=>({legId:l.legId,status:l.status,lots:l.lots,brokerPositionId:l.brokerPositionId,brokerOrderId:l.brokerOrderId,originatingOrderId:l.originatingOrderId}));
 const payload={confirmStateOnly:true,tradeAccountId:group.tradeAccountId,snapshotAt:at+1,protectedTickets:['keep','keep-order','p3','p4','p5','p6'],manifest};
 const call=body=>node.fetch(new Request('https://internal/groups/'+encodeURIComponent(group.id)+'/owner-retire',{method:'POST',headers:{'content-type':'application/json','x-mkety-internal-token':'fixture','x-mkety-workspace-id':group.workspaceId},body:JSON.stringify(body)}));
 const before=setup.sqlite.prepare('SELECT COUNT(*) n FROM trading_replication_journal').get().n;
 setup.sqlite.prepare("INSERT INTO destination_deliveries(id,workspace_id,destination_type,destination_ref,idempotency_key,status,request_payload) VALUES ('busy','workspace-1','mt5','trade-account:account-1','busy','PENDING',?)").run(JSON.stringify({groupId:group.id}));
 setup.sqlite.prepare("INSERT INTO destination_deliveries(id,workspace_id,destination_type,destination_ref,idempotency_key,status,request_payload) VALUES ('unrelated','workspace-1','mt5','trade-account:account-1','unrelated','PENDING',?)").run(JSON.stringify({groupId:'different-group'}));
 assert.equal((await (await call(payload)).json()).outcome,'STALE');
 setup.sqlite.exec("UPDATE destination_deliveries SET status='FAILED',failure_class='TERMINAL' WHERE id='busy'");
 setup.sqlite.exec("INSERT INTO destination_deliveries(id,workspace_id,destination_type,destination_ref,idempotency_key,status,created_at,updated_at) VALUES ('old-unbound','workspace-1','mt5','trade-account:account-1','old-unbound','PENDING','2000-01-01T00:00:00Z','2000-01-01T00:00:00Z')");
 setup.sqlite.exec("INSERT INTO destination_deliveries(id,workspace_id,destination_type,destination_ref,idempotency_key,status,created_at,updated_at) VALUES ('unknown-retry','workspace-1','mt5','trade-account:account-1','unknown-retry','RETRYABLE','2000-01-01T00:00:00Z','2000-01-01T00:00:00Z')");
 assert.equal((await (await call(payload)).json()).reason,'VERSION_OR_DELIVERY_GUARD');
 setup.sqlite.exec("UPDATE destination_deliveries SET status='FAILED',failure_class='TERMINAL' WHERE id='unknown-retry'");
 const oldReservation=JSON.stringify({groupId:group.id,action:{legId:'stale-open'}});
 setup.sqlite.prepare("INSERT INTO destination_deliveries(id,workspace_id,destination_type,destination_ref,idempotency_key,status,request_payload,created_at,updated_at) VALUES ('abandoned','workspace-1','mt5','trade-account:account-1','abandoned','PENDING',?,'2000-01-01T00:00:00Z','2000-01-01T00:00:00Z')").run(oldReservation);
 setup.sqlite.prepare("INSERT INTO destination_deliveries(id,workspace_id,destination_type,destination_ref,idempotency_key,status,request_payload,created_at,updated_at) VALUES ('due','workspace-1','mt5','trade-account:account-1','due','RETRYABLE',?,'2000-01-01T00:00:00Z','2000-01-01T00:00:00Z')").run(oldReservation);
 assert.equal((await (await call(payload)).json()).reason,'VERSION_OR_DELIVERY_GUARD');
 setup.sqlite.exec("UPDATE destination_deliveries SET status='FAILED',failure_class='TERMINAL' WHERE id='due'");
 assert.equal((await (await call({...payload,manifest:[...manifest,original.legs[0]]})).json()).outcome,'STALE');
 assert.deepEqual(await (await call(payload)).json(),{outcome:'APPLIED',retired:2});
 const saved=await store.loadGroup(group.workspaceId,group.id);
 assert.equal(saved.status,'OPEN');assert.equal(saved.legs[0].lots,0.18);
 assert.equal(saved.legs[1].status,'CLOSED');assert.equal(saved.legs[1].executedLots,0.02);
 assert.equal(saved.legs[1].lastBrokerStatus,'ACTIVITY_CONFIRMED');assert.deepEqual(saved.legs[1].brokerDealIds,['prior']);assert.equal(saved.legs[1].closedAt,undefined);
 assert.equal(setup.sqlite.prepare("SELECT status FROM destination_deliveries WHERE id='abandoned'").get().status,'PENDING');
 assert.equal(saved.legs[2].status,'CANCELLED');assert.equal(saved.legs[2].brokerOrderId,'old-order');
 assert.equal(saved.legs[3].status,'PENDING');assert.equal(saved.legs[3].lots,0.02);
 assert.equal(setup.sqlite.prepare('SELECT COUNT(*) n FROM trading_replication_journal').get().n,before+1);
 await assert.rejects(store.saveGroup(original),/RECONCILED_TERMINAL_LEG_CONFLICT/);
 assert.equal((await store.recordBrokerObservation(group.workspaceId,group.id,'stale-open',{observedAt:Date.now(),status:'UNRESOLVED'})).outcome,'STALE');
 await store.saveGroup({...saved,updatedAt:Date.now()+1,legs:saved.legs.map(l=>l.legId==='keep-pending'?{...l,stopLoss:158}:l)});
 assert.equal(Number((await store.loadGroup(group.workspaceId,group.id)).legs[3].stopLoss),158);
 setup.sqlite.close();
});

test('identical confirmed broker observations update only the local cursor and preserve meaningful changes',async()=>{
 const s=testStore();try{const store=createTradingTradeStatePersistence({authority:s.authority});await store.saveGroup(group);
 const at=1770000000000;
 const first={observedAt:at,status:'ACTIVITY_CONFIRMED',sourceVersion:'MANUAL',snapshotFingerprint:'snapshot',dealIds:['deal-a'],stopLoss:1.105};
 const observe=x=>store.recordBrokerObservation(group.workspaceId,group.id,group.legs[0].legId,x);
 const count=()=>s.sqlite.prepare('SELECT COUNT(*) n FROM trading_replication_journal').get().n;
 assert.equal((await observe(first)).outcome,'APPLIED');assert.equal(count(),2);
 assert.equal((await observe({...first,observedAt:at+60000})).outcome,'APPLIED');assert.equal(count(),2);
 assert.equal(s.sqlite.prepare('SELECT last_broker_observed_at FROM position_legs').get().last_broker_observed_at,new Date(at+60000).toISOString());
 assert.equal((await observe({...first,observedAt:at+30000})).outcome,'STALE');assert.equal(count(),2);
 await observe({...first,observedAt:at+120000,dealIds:['deal-a','deal-b']});assert.equal(count(),3);
 await observe({...first,observedAt:at+180000,dealIds:['deal-a','deal-b'],stopLoss:null});assert.equal(count(),4);
 assert.equal(s.sqlite.prepare('SELECT stop_loss FROM position_legs').get().stop_loss,null);
 s.sqlite.prepare('UPDATE trading_storage_control SET writes_fenced=1 WHERE singleton_id=1').run();
 await assert.rejects(()=>observe({...first,observedAt:at+240000}),/write-fenced/);assert.equal(count(),4);
 }finally{s.sqlite.close()}
});

test('D1-only history retirement preserves conditional repair claims without routine snapshots',async()=>{const s=testStore(),store=createTradingTradeStatePersistence({authority:s.authority});try{const at=Date.now();await store.saveGroup({...group,updatedAt:at-1000});s.sqlite.exec("INSERT INTO trading_replication_checkpoints VALUES('trading-d1-only-retired-history-v1','d1_to_postgres',1,1,CURRENT_TIMESTAMP)");const snap=await store.loadGroupForRepair(group.workspaceId,group.id);await store.recordBrokerObservation(group.workspaceId,group.id,group.legs[0].legId,{observedAt:at,status:'NO_CHANGE',snapshotFingerprint:'p'});assert.equal(s.sqlite.prepare('SELECT COUNT(*) n FROM trading_replication_journal').get().n,1);await assert.rejects(()=>store.saveGroup({...snap.group,updatedAt:at+1000},{expectedVersion:snap.version}),/TRADE_STATE_REPAIR_VERSION_CONFLICT/);const fresh=await store.loadGroupForRepair(group.workspaceId,group.id);await store.saveGroup({...fresh.group,updatedAt:at+2000},{expectedVersion:fresh.version});const rows=s.sqlite.prepare('SELECT payload_json FROM trading_replication_journal ORDER BY sequence').all();assert.equal(rows.length,2);assert.equal(JSON.parse(rows[1].payload_json)[0],'mkety-trading-journal:receipt:v1');assert.ok(rows[1].payload_json.length<120);await assert.rejects(()=>store.saveGroup({...fresh.group,updatedAt:at+2000},{expectedVersion:fresh.version}),/TRADE_STATE_REPAIR_VERSION_CONFLICT/);}finally{s.sqlite.close()}});

test('compact standby dirty triggers do not reject committed new trade groups or broker observations', async () => {
 const setup=testStore();
 const {d1DirtyCaptureDDL}=await import('../src/persistence/trading_dirty_keys.js');
 // Install the exact production trigger definitions for the two state tables.
 for(const sql of d1DirtyCaptureDDL())if(sql.startsWith('CREATE TABLE')||/standby_dirty_position_(groups|legs)_/.test(sql))setup.sqlite.exec(sql);
 // Cloudflare reports the delta in sqlite3_total_changes(), including triggers.
 const originalPrepare=setup.binding.prepare.bind(setup.binding);
 setup.binding.prepare=sql=>{
   const stmt=originalPrepare(sql),run=stmt.run;
   stmt.run=()=>{const before=setup.sqlite.prepare('SELECT total_changes() n').get().n;const result=run();return {...result,meta:{...result.meta,changes:setup.sqlite.prepare('SELECT total_changes() n').get().n-before}};};
   return stmt;
 };
 const store=createTradingTradeStatePersistence({authority:setup.authority});
 const at=Date.now();
 await store.saveGroup({...group,createdAt:at,updatedAt:at,status:'PLANNED',legs:group.legs.map(l=>({...l,status:'PLANNED',brokerPositionId:null}))});
 assert.equal((await store.loadGroup(group.workspaceId,group.id)).status,'PLANNED');
 await store.saveGroup({...group,createdAt:at,updatedAt:at+1});
 assert.equal((await store.loadGroup(group.workspaceId,group.id)).legs[0].brokerPositionId,'position-1');
 assert.equal((await store.recordBrokerObservation(group.workspaceId,group.id,group.legs[0].legId,{observedAt:at+2,status:'NO_CHANGE'})).outcome,'APPLIED');
 assert.equal((await store.recordBrokerObservation(group.workspaceId,group.id,group.legs[0].legId,{observedAt:at+2,status:'NO_CHANGE'})).outcome,'STALE');
 assert.equal(setup.sqlite.prepare("SELECT count(*) n FROM trading_standby_dirty_keys WHERE table_name IN ('position_groups','position_legs')").get().n,2);
 setup.sqlite.close();
});
