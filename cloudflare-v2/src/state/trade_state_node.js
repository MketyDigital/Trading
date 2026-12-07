import { TradeStateStore, TradeStateCoordinator } from './trade_state_store.js';
import { resolveTradingStorageAuthority } from '../persistence/trading_storage_authority.js';
import { createPostgresTradingDatabase } from '../persistence/postgres_database.js';
import { createTradingTradeStatePersistence } from '../persistence/trading_trade_state_repository.js';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

async function body(request) {
  try { return await request.json(); } catch { return null; }
}

function workspaceHeader(request) {
  return String(request.headers.get('x-mkety-workspace-id') || '').trim();
}

function storageRuntimeEnabled(env = {}) {
  return /^(1|true|yes|on)$/i.test(String(env.TRADING_STORAGE_RUNTIME_ENABLED || '').trim());
}

async function withTradingPersistence(env, method, ...args) {
  const authority = resolveTradingStorageAuthority(env);
  let postgresDatabase = null;
  try {
    if (authority.kind === 'postgres') postgresDatabase = await createPostgresTradingDatabase(authority.binding);
    const persistence = createTradingTradeStatePersistence({ authority, postgresDatabase });
    return await persistence[method](...args);
  } finally {
    await postgresDatabase?.close();
  }
}

function lazyPersistence(promise, env = {}) {
  return {
    async saveGroup(group, options) {
      if (storageRuntimeEnabled(env)) return withTradingPersistence(env, 'saveGroup', group, options);
      const persistence = await promise;
      return persistence ? persistence.saveGroup(group) : group;
    },
    async loadGroup(workspaceId, groupId) {
      if (storageRuntimeEnabled(env)) return withTradingPersistence(env, 'loadGroup', workspaceId, groupId);
      const persistence = await promise;
      return persistence ? persistence.loadGroup(workspaceId, groupId) : null;
    },
    async loadGroupForRepair(workspaceId, groupId) {
      if (storageRuntimeEnabled(env)) return withTradingPersistence(env, 'loadGroupForRepair', workspaceId, groupId);
      return null;
    },
    async loadActive(workspaceId) {
      if (storageRuntimeEnabled(env)) return withTradingPersistence(env, 'loadActive', workspaceId);
      const persistence = await promise;
      return persistence ? persistence.loadActive(workspaceId) : [];
    },
    async recordBrokerObservation(workspaceId, groupId, legId, observation) {
      if (storageRuntimeEnabled(env)) return withTradingPersistence(env, 'recordBrokerObservation', workspaceId, groupId, legId, observation);
      const persistence = await promise;
      return persistence?.recordBrokerObservation
        ? persistence.recordBrokerObservation(workspaceId, groupId, legId, observation)
        : null;
    },
  };
}

export class TradeStateNode {
  constructor(state, env = {}) {
    this.state = state;
    this.env = env;
    const persistencePromise = Promise.resolve(null);
    this.persistence = lazyPersistence(persistencePromise, env);
    this.activeIndexEnabled = env.TRADE_STATE_ACTIVE_INDEX_ENABLED === 'true';
    this.store = new TradeStateStore(state.storage, { persistence: this.persistence, activeIndexEnabled: this.activeIndexEnabled });
    this.coordinator = new TradeStateCoordinator(this.store, {
      correlationWindowMs: Number(env.TRADE_CORRELATION_WINDOW_MS || 120000),
    });
    this.workspaceStores = new Map();
    this.reconciliationTail = Promise.resolve();
    this.onlineStateTail = Promise.resolve();
  }

  authorized(request) {
    const expected = String(this.env.TRADE_STATE_INTERNAL_TOKEN || '');
    const received = String(request.headers.get('x-mkety-internal-token') || '');
    return Boolean(expected && received && expected === received);
  }

  runtimeForWorkspace(workspaceId) {
    const id = String(workspaceId || '').trim();
    if (!id) return { store: this.store, coordinator: this.coordinator };
    if (!this.workspaceStores.has(id)) {
      const store = new TradeStateStore(this.state.storage, { persistence: this.persistence, workspaceId: id, activeIndexEnabled: this.activeIndexEnabled });
      this.workspaceStores.set(id, {
        store,
        coordinator: new TradeStateCoordinator(store, {
          correlationWindowMs: Number(this.env.TRADE_CORRELATION_WINDOW_MS || 120000),
        }),
      });
    }
    return this.workspaceStores.get(id);
  }

  async fetch(request) {
    if (!this.authorized(request)) return json({ error: 'unauthorized' }, 401);
    if(this.env.TRADING_STORAGE_SWITCH_PAUSED==='true'&&this.env.TRADING_STORAGE_SWITCH_FROZEN==='true'&&request.method!=='GET')return json({error:'TRADING_STORAGE_SWITCH_PAUSED',retryable:true},503);
    if (this.env.OWNER_STATE_RETIREMENT_ENABLED !== 'true' && this.env.BROKER_ACTIVITY_HISTORICAL_REPAIR_ENABLED !== 'true'
      && (this.env.BROKER_ACTIVITY_ONLINE_RECONCILIATION_ENABLED !== 'true' || this.env.BROKER_ACTIVITY_ONLINE_RECONCILIATION_APPLY !== 'true')) return this.handleStateRequest(request);
    // Online repair shares the existing workspace DO with its normal writers.
    // Serialize only the local state RPCs, never broker or Telegram network
    // requests. Different workspace objects remain independent.
    const run = () => this.handleStateRequest(request);
    const pending = this.onlineStateTail.then(run,run);
    this.onlineStateTail = pending.catch(()=>{});
    return pending;
  }

  async handleStateRequest(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();
    const headerWorkspaceId = workspaceHeader(request);

    if (method === 'GET' && path === '/groups/active') {
      const { store } = this.runtimeForWorkspace(headerWorkspaceId);
      return json({ groups: await store.listActive() });
    }

    if (method === 'POST' && path === '/groups') {
      const group = await body(request);
      if (!group?.id) return json({ error: 'group id required' }, 400);
      const workspaceId = headerWorkspaceId || String(group.workspaceId || '').trim();
      if (headerWorkspaceId && group?.workspaceId && String(group.workspaceId) !== headerWorkspaceId) {
        return json({ error: 'workspace mismatch' }, 400);
      }
      const { store } = this.runtimeForWorkspace(workspaceId);
      return json(await store.putGroup(group), 201);
    }

    if (method === 'POST' && path === '/correlate') {
      const payload = await body(request);
      if (!payload?.event || !payload?.interpretation) return json({ error: 'event and interpretation required' }, 400);
      const workspaceId = headerWorkspaceId || String(payload.event?.workspace_hint || '').trim();
      const { coordinator } = this.runtimeForWorkspace(workspaceId);
      return json(await coordinator.correlate(payload.event, payload.interpretation, payload.nowMs ?? Date.now()));
    }

    const { store } = this.runtimeForWorkspace(headerWorkspaceId);
    const retirementMatch=path.match(/^\/groups\/([^/]+)\/owner-retire$/);
    if(method==='POST'&&retirementMatch){
      if(this.env.OWNER_STATE_RETIREMENT_ENABLED!=='true'||!storageRuntimeEnabled(this.env))return json({error:'owner retirement disabled'},403);
      if(!headerWorkspaceId)return json({error:'workspace header required'},400);
      const payload=await body(request);
      if(payload?.confirmStateOnly!==true)return json({error:'state only confirmation required'},400);
      return json(await store.retireOwnerConfirmedLegs(decodeURIComponent(retirementMatch[1]),payload));
    }
    const activityRepairMatch = path.match(/^\/groups\/([^/]+)\/legs\/([^/]+)\/(reconcile-broker-activity|reconcile-historical-closure)$/);
    if (method === 'POST' && activityRepairMatch) {
      if (!headerWorkspaceId) return json({ error: 'workspace header required' }, 400);
      const historical = activityRepairMatch[3]==='reconcile-historical-closure';
      if (historical && this.env.BROKER_ACTIVITY_HISTORICAL_REPAIR_ENABLED !== 'true') return json({error:'historical reconciliation disabled'},403);
      const online = historical || this.env.BROKER_ACTIVITY_ONLINE_RECONCILIATION_ENABLED === 'true';
      const maintenance = this.env.BROKER_ACTIVITY_RECONCILIATION_MODE === 'maintenance'
        && this.env.BROKER_ACTIVITY_RECONCILIATION_DRAINED === 'true'
        && this.env.BROKER_ACTIVITY_RECONCILIATION_APPLY === 'true';
      if (!storageRuntimeEnabled(this.env) || (!online && !maintenance)) return json({ error: 'broker reconciliation disabled' }, 403);
      if (online && !historical && this.env.BROKER_ACTIVITY_ONLINE_RECONCILIATION_APPLY !== 'true') return json({ error: 'online reconciliation apply disabled' },403);
      const payload = await body(request);
      if (!payload?.tradeAccountId || !payload?.brokerPositionId || !payload?.snapshot) return json({ error: 'closure evidence required' }, 400);
      const groupId = decodeURIComponent(activityRepairMatch[1]);
      const legId = decodeURIComponent(activityRepairMatch[2]);
      const repair = async () => {
        const now = Date.now();
        if (typeof payload.observedAt !== 'number' || !Number.isFinite(payload.observedAt)
          || payload.observedAt < now - 120_000 || payload.observedAt > now + 5_000
          || !Array.isArray(payload.snapshot.deals)
          || payload.snapshot.deals.some(deal => !['OUT', 'OUT_BY', '1', '3'].includes(String(deal?.entry).toUpperCase()))) {
          return json({ outcome: 'BLOCKED', reason: 'FRESH_MT5_EXIT_EVIDENCE_REQUIRED' });
        }
        // Online apply rechecks eligibility atomically with its versioned
        // database write, so a separate preliminary query is unnecessary.
        // This also lets an exact already-reconciled replay return UNCHANGED.
        if (!online) {
          const eligibility = await withTradingPersistence(this.env, 'checkBrokerActivityRepairEligibility',
            headerWorkspaceId, groupId, legId, payload.tradeAccountId, payload.brokerPositionId, payload.snapshot);
          if (!eligibility?.eligible) return json({ outcome: 'BLOCKED', reason: eligibility?.reason || 'REPAIR_ELIGIBILITY_UNAVAILABLE' });
        }
        const result = await store.reconcileConfirmedBrokerClosure(groupId, legId, {
          tradeAccountId: payload.tradeAccountId, brokerPositionId: payload.brokerPositionId,
          observedAt: payload.observedAt, snapshot: payload.snapshot, allowPartial: !online, useAuthoritativeState: true, online,
        });
        return json({ outcome: result.outcome });
      };
      // Serialize overlapping maintenance scans for this workspace object.
      const pending = this.reconciliationTail.then(repair, repair);
      this.reconciliationTail = pending.catch(() => {});
      return pending;
    }

    const pendingSnapshotMatch = path.match(/^\/groups\/([^/]+)\/legs\/([^/]+)\/pending-order-snapshot$/);
    if (method === 'POST' && pendingSnapshotMatch) {
      if (!headerWorkspaceId) return json({ error: 'workspace header required' }, 400);
      const payload = await body(request) || {};
      if (!payload.tradeAccountId || !payload.brokerOrderId || !payload.snapshot || typeof payload.snapshot !== 'object') {
        return json({ error: 'tradeAccountId, brokerOrderId, and snapshot are required' }, 400);
      }
      const result = await store.reconcilePendingOrderSnapshot(
        decodeURIComponent(pendingSnapshotMatch[1]),
        decodeURIComponent(pendingSnapshotMatch[2]),
        payload,
      );
      return json(result);
    }

    // Bounded internal batch. Each item uses the same monotonic observation
    // transition as the single route; an invalid item cannot poison siblings.
    if (method === 'POST' && path === '/broker-observations/batch') {
      if (!headerWorkspaceId) return json({ error: 'workspace header required' }, 400);
      const payload = await body(request);
      if (!Array.isArray(payload?.items) || !payload.items.length || payload.items.length > 50) {
        return json({ error: '1 to 50 observations required' }, 400);
      }
      const results = [];
      for (const item of payload.items) {
        try {
          const { groupId, legId, tradeAccountId, brokerPositionId, observation } = item || {};
          if (![groupId, legId, tradeAccountId, brokerPositionId].every(v => typeof v === 'string' && v.trim())
            || !observation || typeof observation !== 'object' || Array.isArray(observation)) {
            results.push({ outcome: 'MISMATCH' }); continue;
          }
          const group = await store.getGroup(groupId);
          const leg = group?.legs?.find(v => String(v.legId) === legId);
          if (!group || String(group.workspaceId) !== headerWorkspaceId
            || String(group.tradeAccountId) !== tradeAccountId
            || !leg || String(leg.brokerPositionId) !== brokerPositionId) {
            results.push({ outcome: 'MISMATCH' }); continue;
          }
          const result = await store.recordBrokerObservation(groupId, legId, observation);
          results.push({ outcome: result.outcome });
        } catch {
          results.push({ outcome: 'FAILED' });
        }
      }
      return json({ results });
    }

    const brokerObservationMatch = path.match(/^\/groups\/([^/]+)\/legs\/([^/]+)\/broker-observation$/);
    if (method === 'POST' && brokerObservationMatch) {
      if (!headerWorkspaceId) return json({ error: 'workspace header required' }, 400);
      const payload = await body(request) || {};
      const result = await store.recordBrokerObservation(
        decodeURIComponent(brokerObservationMatch[1]),
        decodeURIComponent(brokerObservationMatch[2]),
        payload,
      );
      return json(result);
    }

    const groupMatch = path.match(/^\/groups\/([^/]+)$/);
    if (method === 'GET' && groupMatch) {
      const group = await store.getGroup(decodeURIComponent(groupMatch[1]));
      return group ? json(group) : json({ error: 'not found' }, 404);
    }

    const sourceEventMatch = path.match(/^\/groups\/([^/]+)\/source-events$/);
    if (method === 'POST' && sourceEventMatch) {
      const payload = await body(request);
      if (payload?.externalEventId == null) return json({ error: 'externalEventId required' }, 400);
      const group = await store.appendSourceEvent(
        decodeURIComponent(sourceEventMatch[1]),
        payload.externalEventId,
        payload.nowMs ?? Date.now(),
      );
      return json(group);
    }

    const bindMatch = path.match(/^\/groups\/([^/]+)\/legs\/([^/]+)\/execution$/);
    if (method === 'POST' && bindMatch) {
      const payload = await body(request) || {};
      const { nowMs, ...execution } = payload;
      const group = await store.bindLegExecution(
        decodeURIComponent(bindMatch[1]),
        decodeURIComponent(bindMatch[2]),
        execution,
        nowMs ?? Date.now(),
      );
      return json(group);
    }

    return json({ error: 'not found' }, 404);
  }
}
