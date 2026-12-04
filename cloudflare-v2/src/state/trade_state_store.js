import { correlateTradingEvent } from '../correlation/trade_correlator.js';

const GROUP_PREFIX = 'group:';
const ACTIVE_STATUSES = new Set(['OPEN', 'PLANNED', 'PENDING']);
const ACTIVE_INDEXES = new WeakMap();

function activeIndexFor(storage) {
  if (!ACTIVE_INDEXES.has(storage)) ACTIVE_INDEXES.set(storage, { keys: null, generation: 0, writing: 0 });
  return ACTIVE_INDEXES.get(storage);
}
function isActiveGroup(group) { return ACTIVE_STATUSES.has(String(group?.status || '')); }

function groupKey(groupId) { return `${GROUP_PREFIX}${groupId}`; }

function persistenceFingerprint(group = {}) {
  // Keep this limited to durable state. Runtime-only object identity or key
  // ordering must not turn an unchanged lifecycle binding into a D1 write.
  return JSON.stringify(group);
}

function ownerRetired(leg) {
  return ['CLOSED','CANCELLED'].includes(leg?.status) && String(leg?.failureCode || '').startsWith('OWNER_RETIRED:') && Number(leg.lots) === 0;
}

function reconciledTerminal(leg) {
  if (ownerRetired(leg)) return true;
  return leg?.status === 'CLOSED' && leg.lastBrokerStatus === 'CLOSURE_RECONCILED'
    && Boolean(leg.brokerPositionId) && Number(leg.lots) === 0;
}

function preservesReconciledTerminal(before, after) {
  if (ownerRetired(before)) return ownerRetired(after)
    && before.status === after.status && before.failureCode === after.failureCode
    && String(before.brokerOrderId ?? '') === String(after.brokerOrderId ?? '')
    && String(before.originatingOrderId ?? '') === String(after.originatingOrderId ?? '')
    && String(before.brokerPositionId ?? '') === String(after.brokerPositionId ?? '')
    && before.lastBrokerObservedAt === after.lastBrokerObservedAt
    && before.lastBrokerStatus === after.lastBrokerStatus
    && before.lastBrokerSourceVersion === after.lastBrokerSourceVersion
    && before.closedAt === after.closedAt
    && JSON.stringify(before.brokerDealIds || []) === JSON.stringify(after.brokerDealIds || []);
  return reconciledTerminal(after)
    && String(before.brokerPositionId) === String(after.brokerPositionId)
    && before.lastBrokerObservedAt === after.lastBrokerObservedAt
    && before.closedAt === after.closedAt
    && before.lastBrokerSourceVersion === after.lastBrokerSourceVersion
    && JSON.stringify(before.brokerDealIds || []) === JSON.stringify(after.brokerDealIds || []);
}

function actionTypeOf(execution = {}) {
  return String(execution?.actionType || '').trim().toUpperCase();
}

function executionStatus(existingLeg = {}, execution = {}) {
  const actionType = actionTypeOf(execution);
  if (actionType === 'CLOSE_POSITION') return 'CLOSED';
  if (actionType === 'CANCEL_PENDING') return 'CANCELLED';
  if (actionType === 'CLOSE_PARTIAL' || actionType === 'MODIFY_POSITION') return 'OPEN';

  const explicit = String(execution?.status || '').trim().toUpperCase();
  if (explicit) return explicit;
  if (execution?.brokerPositionId != null && String(execution.brokerPositionId).trim()) return 'OPEN';
  if (execution?.brokerOrderId != null && String(execution.brokerOrderId).trim()) return 'PENDING';
  return String(existingLeg?.status || 'PLANNED').toUpperCase();
}

function nextLegLots(currentLeg = {}, execution = {}) {
  const actionType = actionTypeOf(execution);
  const executedLots = Number(execution?.executedLots);
  const currentLots = Number(currentLeg?.lots);

  if (actionType === 'CLOSE_POSITION') return Number.isFinite(currentLots) ? 0 : undefined;
  if (actionType === 'CLOSE_PARTIAL') {
    if (!(Number.isFinite(executedLots) && executedLots > 0 && Number.isFinite(currentLots) && currentLots > 0)) return undefined;
    const remaining = currentLots - executedLots;
    if (!(remaining > 0) || remaining >= currentLots) return undefined;
    return Number(remaining.toFixed(12));
  }
  if (actionType === 'OPEN_POSITION' && Number.isFinite(executedLots) && executedLots > 0) return executedLots;
  return undefined;
}

function aggregateGroupStatus(legs = [], currentStatus = 'PLANNED') {
  const allStatuses = legs.map((leg) => String(leg?.status || '').toUpperCase()).filter(Boolean);
  const statuses = allStatuses.filter((status) => status !== 'SUPERSEDED');
  if (statuses.length === 0 && allStatuses.includes('SUPERSEDED')) return 'CLOSED';
  if (statuses.includes('OPEN')) return 'OPEN';
  if (statuses.includes('PENDING')) return 'PENDING';
  if (statuses.length > 0 && statuses.every((status) => status === 'CLOSED')) return 'CLOSED';
  if (statuses.length > 0 && statuses.every((status) => ['FAILED', 'CLOSED', 'CANCELLED'].includes(status))) {
    return statuses.includes('FAILED') ? 'FAILED' : 'CLOSED';
  }
  if (statuses.includes('PLANNED')) return 'PLANNED';
  return String(currentStatus || 'PLANNED').toUpperCase();
}

function executionPatch(currentLeg = {}, execution = {}, nowMs = Date.now()) {
  const actionType = actionTypeOf(execution);
  const patch = { ...execution };

  if (['MODIFY_POSITION', 'CLOSE_PARTIAL', 'CLOSE_POSITION', 'CANCEL_PENDING'].includes(actionType)) {
    for (const key of [
      'brokerPositionId',
      'brokerOrderId',
      'brokerDealId',
      'fillPrice',
      'executedLots',
      'volumeStepLots',
      'minimumLots',
    ]) {
      delete patch[key];
    }
  } else if (patch.fillPrice == null || patch.fillPrice === '') {
    delete patch.fillPrice;
  }

  if (actionType === 'MODIFY_POSITION') {
    if (execution.clearStopLoss === true) patch.stopLoss = null;
    if (execution.clearTakeProfit === true) patch.takeProfit = null;
    delete patch.clearStopLoss;
    delete patch.clearTakeProfit;
  }

  if (actionType === 'OPEN_POSITION' && String(execution?.status || '').trim().toUpperCase() !== 'FAILED') {
    patch.openedAt = Number.isFinite(Number(currentLeg?.openedAt)) ? Number(currentLeg.openedAt) : Number(nowMs);
  }
  if (actionType === 'CLOSE_POSITION' || actionType === 'CANCEL_PENDING') {
    patch.closedAt = Number(nowMs);
  }

  return patch;
}

export class TradeStateStore {
  constructor(storage, { persistence = null, workspaceId = null, activeIndexEnabled = false } = {}) {
    if (!storage?.get || !storage?.put || !storage?.list) throw new TypeError('durable storage interface is required');
    if (persistence && (!persistence?.saveGroup || !persistence?.loadActive || !persistence?.loadGroup)) {
      throw new TypeError('trade state persistence interface is invalid');
    }
    this.storage = storage;
    this.persistence = persistence;
    this.workspaceId = workspaceId == null ? null : String(workspaceId);
    this.hydrated = false;
    this.persistedFingerprints = new Map();
    this.activeIndexEnabled = activeIndexEnabled === true;
    this.activeIndex = activeIndexFor(storage);
  }

  async putLocalGroup(key, value) {
    const index = this.activeIndex;
    // In-flight writes invalidate snapshots; overlapping writes conservatively
    // discard the index. No additional durable keys or storage writes.
    if (index.writing) index.keys = null;
    index.writing++;
    index.generation++;
    try {
      await this.storage.put(key, value);
      if (index.keys) {
        if (isActiveGroup(value)) index.keys.add(key);
        else index.keys.delete(key);
      }
    } catch (error) {
      index.keys = null;
      throw error;
    } finally {
      index.writing--;
      index.generation++;
    }
  }

  async hydrateActive() {
    if (this.hydrated || !this.persistence || !this.workspaceId) return;
    const groups = await this.persistence.loadActive(this.workspaceId);
    for (const group of groups || []) {
      const key = groupKey(group.id);
      const local = await this.storage.get(key);
      if (!local || persistenceFingerprint(local) !== persistenceFingerprint(group)) {
        await this.putLocalGroup(key, group);
      }
    }
    this.hydrated = true;
  }

  async getGroup(groupId) {
    const local = await this.storage.get(groupKey(groupId));
    if (local) return local;
    if (!this.persistence || !this.workspaceId) return null;
    const recovered = await this.persistence.loadGroup(this.workspaceId, groupId);
    if (!recovered) return null;
    await this.putLocalGroup(groupKey(groupId), recovered);
    return recovered;
  }

  async putGroup(group, { expectedVersion = null, onlineRepair = null, ownerRetirement = false } = {}) {
    if (!group?.id) throw new TypeError('group id is required');
    if (this.workspaceId && group?.workspaceId && String(group.workspaceId) !== this.workspaceId) {
      throw new Error('trade state store workspace mismatch');
    }
    const value = {
      ...group,
      sourceEventIds: [...new Set((group.sourceEventIds || []).map(String))],
      legs: Array.isArray(group.legs) ? group.legs.map((leg) => ({ ...leg })) : [],
    };
    const key = groupKey(group.id);
    const local = await this.storage.get(key);
    // A caller may have loaded a group before an exact broker closure was
    // reconciled. Reject that stale whole-group snapshot rather than resurrect
    // a terminal leg. Normal unreconciled groups retain existing semantics.
    for (const previous of local?.legs || []) {
      if (!reconciledTerminal(previous)) continue;
      const incoming = value.legs.find(leg => String(leg.legId) === String(previous.legId));
      if (!preservesReconciledTerminal(previous, incoming)) {
        throw new Error('RECONCILED_TERMINAL_LEG_CONFLICT');
      }
    }
    if (value.legs.some(ownerRetired) && !value.legs.some(l=>ACTIVE_STATUSES.has(l.status)) && ACTIVE_STATUSES.has(value.status)) value.status='CLOSED';
    const fingerprint = persistenceFingerprint(value);
    if (this.persistence && (expectedVersion !== null || this.persistedFingerprints.get(String(value.id)) !== fingerprint)) {
      try {
        await this.persistence.saveGroup(value, { expectedVersion, onlineRepair, ownerRetirement });
      } catch (error) {
        // If a prior DB commit survived but its DO cache update did not, a
        // terminal/version conflict is a signal to recover authoritative state,
        // not to keep retrying the stale in-memory snapshot.
        if (this.workspaceId && ['RECONCILED_TERMINAL_LEG_CONFLICT','TRADE_STATE_REPAIR_VERSION_CONFLICT'].includes(error?.message)) {
          this.persistedFingerprints.delete(String(value.id));
          const current = await this.persistence.loadGroup(this.workspaceId,value.id);
          if (current) await this.putLocalGroup(key,current);
        }
        throw error;
      }
      this.persistedFingerprints.set(String(value.id), fingerprint);
    }
    if (!local || persistenceFingerprint(local) !== fingerprint) {
      await this.putLocalGroup(key, value);
    }
    return value;
  }

  async listActive() {
    await this.hydrateActive();
    const index = this.activeIndex;
    if (this.activeIndexEnabled && index.keys && !index.writing) {
      const generation = index.generation;
      const keys = [...index.keys].sort();
      const groups = [];
      for (let offset = 0; offset < keys.length; offset += 100) {
        const chunk = keys.slice(offset, offset + 100);
        // Real DO storage supports a bounded multi-key get. Keep compatibility
        // with storage adapters that only implement single-key get.
        const rows = await this.storage.get(chunk);
        if (rows instanceof Map) {
          groups.push(...chunk.map(key => rows.get(key)));
        } else {
          groups.push(...await Promise.all(chunk.map(key => this.storage.get(key))));
        }
      }
      if (generation === index.generation && !index.writing && groups.every(isActiveGroup)) {
        return groups;
      }
      index.keys = null;
    }
    const generation = index.generation;
    const rows = await this.storage.list({ prefix: GROUP_PREFIX });
    const active = [...rows.entries()].filter(([, group]) => isActiveGroup(group));
    if (this.activeIndexEnabled && !index.writing && generation === index.generation) {
      index.keys = new Set(active.map(([key]) => key));
    }
    return active.map(([, group]) => group);
  }

  async appendSourceEvent(groupId, externalEventId, nowMs = Date.now()) {
    const group = await this.getGroup(groupId);
    if (!group) throw new Error('position group not found');
    group.sourceEventIds = [...new Set([...(group.sourceEventIds || []).map(String), String(externalEventId)])];
    group.updatedAt = Number(nowMs);
    return this.putGroup(group);
  }

  async bindLegExecution(groupId, legId, execution = {}, nowMs = Date.now()) {
    const group = await this.getGroup(groupId);
    if (!group) throw new Error('position group not found');
    const index = (group.legs || []).findIndex((leg) => String(leg.legId) === String(legId));
    if (index < 0) throw new Error('position group leg not found');
    const currentLeg = group.legs[index];
    // A late management result cannot reopen a proven terminal position.
    // An attempted new OPEN against its historical leg ID is a conflict,
    // not a successful binding of a new broker operation.
    if (reconciledTerminal(currentLeg)) {
      if (ownerRetired(currentLeg)) throw new Error('RECONCILED_TERMINAL_LEG_CONFLICT');
      if (['MODIFY_POSITION','CLOSE_PARTIAL','CLOSE_POSITION'].includes(actionTypeOf(execution))
        && (execution.brokerPositionId == null || String(execution.brokerPositionId) === String(currentLeg.brokerPositionId))) return group;
      throw new Error('RECONCILED_TERMINAL_LEG_CONFLICT');
    }
    const status = executionStatus(currentLeg, execution);
    const lots = nextLegLots(currentLeg, execution);
    const patch = executionPatch(currentLeg, execution, nowMs);
    group.legs[index] = {
      ...currentLeg,
      ...patch,
      requestedLots: Number.isFinite(Number(currentLeg?.requestedLots)) ? Number(currentLeg.requestedLots) : Number(currentLeg?.lots),
      ...(Number.isFinite(lots) && lots >= 0 ? { lots } : {}),
      status,
    };

    const storedEntryPrice = Number(group.entryPrice);
    if (actionTypeOf(execution) === 'OPEN_POSITION' && !(Number.isFinite(storedEntryPrice) && storedEntryPrice > 0)) {
      const fillPrice = Number(execution?.fillPrice);
      if (Number.isFinite(fillPrice) && fillPrice > 0) group.entryPrice = fillPrice;
    }

    if (actionTypeOf(execution) === 'MODIFY_POSITION') {
      const openLegs = group.legs.filter((leg) => String(leg?.status || '').toUpperCase() === 'OPEN');
      if (openLegs.length > 0) {
        const stopValues = openLegs.map((leg) => leg.stopLoss).filter((value) => value != null && Number.isFinite(Number(value))).map(Number);
        if (stopValues.length === openLegs.length && new Set(stopValues).size === 1) group.stopLoss = stopValues[0];
        else if (execution.clearStopLoss === true && openLegs.every((leg) => leg.stopLoss == null)) group.stopLoss = null;
      }
    }

    group.status = aggregateGroupStatus(group.legs, group.status);
    group.updatedAt = Number(nowMs);
    return this.putGroup(group);
  }

  // Administrative retirement is not broker evidence. Preserve the prior
  // broker observation, deal IDs and executed volume; do not fabricate exit
  // timestamps, prices or deals. Only exact, frozen identities are eligible.
  async retireOwnerConfirmedLegs(groupId, {tradeAccountId, snapshotAt, manifest, protectedTickets} = {}) {
    if (!this.workspaceId || !Number.isFinite(snapshotAt) || snapshotAt<=0 || snapshotAt>Date.now()
      || !Array.isArray(manifest) || !manifest.length || manifest.length>50
      || !Array.isArray(protectedTickets) || protectedTickets.length!==6) return {outcome:'BLOCKED',retired:0};
    const versioned=await this.persistence?.loadGroupForRepair(this.workspaceId,groupId);
    const group=versioned?.group;
    if (!group || !versioned.version || String(group.workspaceId)!==this.workspaceId
      || String(group.tradeAccountId)!==String(tradeAccountId)) return {outcome:'BLOCKED',retired:0};
    // A group created/updated after the owner snapshot is never retired:
    // an in-flight/new signal may have changed its broker binding.
    if (!Number.isFinite(group.createdAt)||!Number.isFinite(group.updatedAt)||group.createdAt>snapshotAt||group.updatedAt>snapshotAt)
      return {outcome:'STALE',retired:0,reason:'GROUP_CHANGED_AFTER_SNAPSHOT'};
    const ids=new Set(protectedTickets.map(String));
    if(ids.size!==6||[...ids].some(id=>!id.trim()||id.length>128))return {outcome:'BLOCKED',retired:0};
    const targets=new Map(manifest.map(item=>[String(item.legId),item]));
    if(targets.size!==manifest.length)return {outcome:'BLOCKED',retired:0};
    const ticketFields=['brokerPositionId','brokerOrderId','originatingOrderId'];
    // An unrelated unbound planned sibling does not invalidate an exact
    // historical binding. Preserve it; the delivery guard still checks the
    // whole group for outstanding execution/binding operations.
    let retired=0;
    const legs=group.legs.map(leg=>{
      const item=targets.get(String(leg.legId));
      if(!item)return leg;
      if(!['OPEN','PENDING'].includes(leg.status)||leg.status!==item.status
        || ticketFields.some(k=>String(leg[k]??'')!==String(item[k]??'')||ids.has(String(leg[k]??'')))
        || !ticketFields.some(k=>String(leg[k]??'').trim())
        || (leg.openedAt!=null && (!Number.isFinite(leg.openedAt)||leg.openedAt>snapshotAt))
        || Number(leg.lots)!==Number(item.lots)) return leg;
      // Preserve prior failure code as a suffix, no manufactured broker fact.
      retired++;
      return {...leg,status:leg.status==='OPEN'?'CLOSED':'CANCELLED',lots:0,
        lifecycleTrackingEnabled:false,failureCode:'OWNER_RETIRED:'+String(leg.failureCode??'')};
    });
    // All-or-nothing for one group. No partially applied stale manifest.
    if(retired!==targets.size)return {outcome:'STALE',retired:0,reason:'LEG_IDENTITY_CHANGED'};
    const status=aggregateGroupStatus(legs,group.status);
    try {
      await this.putGroup({...group,legs,status,updatedAt:Date.now()},{expectedVersion:versioned.version,ownerRetirement:{snapshotAt}});
      return {outcome:'APPLIED',retired};
    } catch(error) {
      if(['TRADE_STATE_REPAIR_VERSION_CONFLICT','RECONCILED_TERMINAL_LEG_CONFLICT'].includes(error?.message))return {outcome:'STALE',retired:0,reason:error.message==='TRADE_STATE_REPAIR_VERSION_CONFLICT'?'VERSION_OR_DELIVERY_GUARD':'TERMINAL_GUARD'};
      throw error;
    }
  }

  // State-only repair primitive. The caller must freshly authenticate the
  // broker account/environment and independently preserve any downstream
  // management obligations. This method never invokes a broker executor.
  async reconcileConfirmedBrokerClosure(groupId, legId, {
    tradeAccountId, brokerPositionId, observedAt, snapshot, allowPartial = false, useAuthoritativeState = false, online = false,
  } = {}) {
    // Maintenance repair reads the current authority rather than a stale DO
    // cache. Normal state callers retain the existing local recovery path.
    const versioned = useAuthoritativeState && typeof this.persistence?.loadGroupForRepair === 'function'
      ? await this.persistence.loadGroupForRepair(this.workspaceId,groupId) : null;
    const group = versioned?.group ?? (useAuthoritativeState
      ? await this.persistence?.loadGroup(this.workspaceId, groupId)
      : await this.getGroup(groupId));
    if (useAuthoritativeState && typeof this.persistence?.loadGroupForRepair === 'function' && !versioned?.version) {
      return { outcome:'STALE', group:group || null };
    }
    if (!group) return { outcome: 'NOT_FOUND', group: null };
    if (!this.workspaceId || String(group.workspaceId) !== this.workspaceId
      || !tradeAccountId || String(group.tradeAccountId) !== String(tradeAccountId)
      || !brokerPositionId || String(snapshot?.positionId) !== String(brokerPositionId)) {
      return { outcome: 'MISMATCH', group };
    }
    const matching = (group.legs || []).filter(leg => String(leg.brokerPositionId ?? '') === String(brokerPositionId));
    if (matching.length !== 1 || String(matching[0].legId) !== String(legId)) return { outcome: 'MISMATCH', group };
    const leg = matching[0];
    const initial = snapshot?.initialLots;
    const closed = snapshot?.closedLots;
    const deals = snapshot?.deals;
    const tolerance = 1e-8;
    if (online && (!versioned?.version || allowPartial)) return { outcome:'BLOCKED',group };
    const full = snapshot?.isOpen === false && Math.abs(initial - closed) <= tolerance;
    const partial = allowPartial === true && snapshot?.isOpen === true && initial - closed > tolerance;
    if (typeof observedAt !== 'number' || !Number.isFinite(observedAt) || observedAt <= 0
      || (!full && !partial) || typeof initial !== 'number' || typeof closed !== 'number'
      || !Number.isFinite(initial) || !Number.isFinite(closed) || initial <= 0 || closed <= 0
      || !Array.isArray(deals) || !deals.length || deals.length > 100
      || deals.some(deal => !String(deal?.dealId ?? '').trim()
        || String(deal?.positionId ?? '') !== String(brokerPositionId)
        || typeof deal?.lots !== 'number' || !Number.isFinite(deal.lots) || deal.lots <= 0)) {
      return { outcome: 'UNRESOLVED', group };
    }
    const dealIds = deals.map(deal => String(deal.dealId).trim()).sort();
    if (new Set(dealIds).size !== dealIds.length
      || Math.abs(deals.reduce((sum, deal) => sum + deal.lots, 0) - closed) > tolerance) {
      return { outcome: 'UNRESOLVED', group };
    }
    if (leg.status === 'CLOSED') return { outcome: full ? 'UNCHANGED' : 'MISMATCH', group };
    if (leg.status !== 'OPEN') return { outcome: 'MISMATCH', group };
    const prior = Number(leg.lastBrokerObservedAt);
    if ((Number.isFinite(prior) && observedAt <= prior)
      || (Number.isFinite(Number(group.updatedAt)) && observedAt < Number(group.updatedAt))) {
      return { outcome: 'STALE', group };
    }
    const currentLots = Number(leg.lots);
    const remaining = full ? 0 : Number((initial - closed).toFixed(12));
    if (!Number.isFinite(currentLots) || currentLots <= 0 || currentLots > initial + tolerance
      || remaining > currentLots + tolerance) {
      return { outcome: 'UNRESOLVED', group };
    }
    if (partial && Math.abs(currentLots - remaining) <= tolerance) return { outcome: 'UNCHANGED', group };
    const next = { ...group,
      legs: group.legs.map(current => current === leg ? {
        ...current, status: full ? 'CLOSED' : 'OPEN', lots: remaining,
        ...(full ? { closedAt: observedAt } : {}),
        lastBrokerObservedAt: observedAt, lastBrokerStatus: full ? 'CLOSURE_RECONCILED' : 'PARTIAL_CLOSURE_RECONCILED',
        lastBrokerSourceVersion: full ? 'FULL_BROKER_CLOSE_EVIDENCE' : 'CUMULATIVE_BROKER_CLOSE_EVIDENCE',
        lastBrokerSnapshotFingerprint: null,
        brokerDealIds: [...new Set([...(current.brokerDealIds || []).map(String), ...dealIds])],
      } : current),
      updatedAt: observedAt,
    };
    next.status = aggregateGroupStatus(next.legs, group.status);
    try {
      return { outcome: 'APPLIED', group: await this.putGroup(next, { expectedVersion: versioned?.version ?? null, onlineRepair: online ? {legId,brokerPositionId,snapshot} : null }) };
    } catch (error) {
      if (error?.message === 'TRADE_STATE_REPAIR_VERSION_CONFLICT') return { outcome:'STALE',group };
      if (error?.message === 'ONLINE_CLOSURE_NOT_ELIGIBLE') return { outcome:'BLOCKED',group };
      throw error;
    }
  }

  async reconcilePendingOrderSnapshot(groupId, logicalLegId, {
    tradeAccountId,
    brokerOrderId,
    snapshot = {},
    nowMs = Date.now(),
  } = {}) {
    const group = await this.getGroup(groupId);
    if (!group) return { outcome: 'NOT_FOUND', group: null };
    if (this.workspaceId && String(group.workspaceId || '') !== this.workspaceId) {
      return { outcome: 'MISMATCH', group };
    }
    if (!tradeAccountId || String(group.tradeAccountId || '') !== String(tradeAccountId)) {
      return { outcome: 'MISMATCH', group };
    }

    const observedIndex = (group.legs || []).findIndex((leg) => String(leg.legId) === String(logicalLegId));
    if (observedIndex < 0) return { outcome: 'NOT_FOUND', group };
    const observedLeg = group.legs[observedIndex];
    if (ownerRetired(observedLeg)) return { outcome:'UNCHANGED',group };
    if (group.legs.some(l=>ownerRetired(l)&&String(l.originatingOrderId??l.brokerOrderId??'')===String(brokerOrderId??''))
      && !group.legs.some(l=>ACTIVE_STATUSES.has(l.status)&&String(l.originatingOrderId??l.brokerOrderId??'')===String(brokerOrderId??''))) return {outcome:'UNCHANGED',group};
    const rootLegId = String(observedLeg.parentLegId || logicalLegId);
    const parentIndex = (group.legs || []).findIndex((leg) => String(leg.legId) === rootLegId);
    const parent = parentIndex >= 0 ? group.legs[parentIndex] : observedLeg;
    const currentOrderId = observedLeg.originatingOrderId ?? observedLeg.brokerOrderId;
    if (!brokerOrderId || String(currentOrderId || '') !== String(brokerOrderId)) {
      return { outcome: 'MISMATCH', group };
    }
    if (observedLeg.lifecycleTrackingEnabled !== true) {
      return { outcome: 'MISMATCH', group };
    }
    if (!observedLeg.lifecycleRole && String(observedLeg.status || '').toUpperCase() !== 'PENDING') {
      return { outcome: 'MISMATCH', group };
    }
    if (observedLeg.lifecycleRole && !['PARENT', 'PENDING_REMAINDER'].includes(observedLeg.lifecycleRole)) {
      return { outcome: 'MISMATCH', group };
    }
    if (observedLeg.lifecycleRole === 'PENDING_REMAINDER'
      && (parentIndex < 0 || parent.lifecycleRole !== 'PARENT' || parent.status !== 'SUPERSEDED')) {
      return { outcome: 'MISMATCH', group };
    }

    const status = String(snapshot.status || '').trim().toUpperCase();
    if (status === 'UNRESOLVED') return { outcome: 'UNCHANGED', group };
    if (!['PENDING', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED'].includes(status)) {
      return { outcome: 'MISMATCH', group };
    }
    const remainingLots = Number(snapshot.remainingLots);
    const observedAt = Number(snapshot.observedAt);
    const requestedLots = Number(parent.requestedLots ?? parent.lots);
    const fills = Array.isArray(snapshot.fills) ? snapshot.fills : null;
    if (!fills || !Number.isFinite(remainingLots) || remainingLots < 0 || !Number.isFinite(observedAt)) {
      return { outcome: 'MISMATCH', group };
    }

    const byPosition = new Map();
    for (const fill of fills) {
      const dealId = String(fill?.dealId ?? '').trim();
      const positionId = String(fill?.positionId ?? '').trim();
      const dealIds = Array.isArray(fill?.dealIds) ? fill.dealIds.map((id) => String(id).trim()).filter(Boolean) : (dealId ? [dealId] : []);
      const lots = Number(fill?.lots);
      const fillPrice = fill?.fillPrice == null ? undefined : Number(fill.fillPrice);
      if (!positionId || (fill?.dealId != null && !dealId) || !(Number.isFinite(lots) && lots > 0)
        || typeof fill?.isOpen !== 'boolean'
        || (fillPrice != null && !(Number.isFinite(fillPrice) && fillPrice > 0))) {
        return { outcome: 'MISMATCH', group };
      }
      const prior = byPosition.get(positionId) || { positionId, lots: 0, dealIds: [], weightedPrice: 0, pricedLots: 0 };
      prior.isOpen = fill.isOpen;
      prior.lots += lots;
      prior.dealIds.push(...dealIds);
      if (Number.isFinite(fillPrice)) {
        prior.weightedPrice += fillPrice * lots;
        prior.pricedLots += lots;
      }
      byPosition.set(positionId, prior);
    }
    const totalFilled = [...byPosition.values()].reduce((sum, fill) => sum + fill.lots, 0);
    const tolerance = 1e-8;
    if (status !== 'CANCELLED' && Number.isFinite(requestedLots) && requestedLots > 0
      && Math.abs(totalFilled + remainingLots - requestedLots) > tolerance) {
      return { outcome: 'MISMATCH', group };
    }
    if (Number.isFinite(requestedLots) && requestedLots > 0 && totalFilled - requestedLots > tolerance) {
      return { outcome: 'MISMATCH', group };
    }
    if (status === 'PENDING' && (totalFilled > tolerance || Math.abs(remainingLots - requestedLots) > tolerance)) {
      return { outcome: 'MISMATCH', group };
    }
    if (status === 'PARTIALLY_FILLED' && (!(totalFilled > 0) || !(remainingLots > 0))) {
      return { outcome: 'MISMATCH', group };
    }
    if (status === 'FILLED' && (!(totalFilled > 0) || remainingLots > tolerance)) {
      return { outcome: 'MISMATCH', group };
    }
    if (status === 'CANCELLED' && remainingLots > tolerance) return { outcome: 'MISMATCH', group };

    const normalizedFills = [...byPosition.values()]
      .sort((a, b) => a.positionId.localeCompare(b.positionId))
      .map((fill) => ({
        positionId: fill.positionId,
        lots: Number(fill.lots.toFixed(12)),
        isOpen: fill.isOpen,
        dealIds: [...new Set(fill.dealIds)].sort(),
        fillPrice: fill.pricedLots > 0 ? Number((fill.weightedPrice / fill.pricedLots).toFixed(12)) : undefined,
      }));
    const sourceVersion = snapshot.sourceVersion == null ? null : String(snapshot.sourceVersion);
    const fingerprint = JSON.stringify({ status, remainingLots: Number(remainingLots.toFixed(12)), fills: normalizedFills });
    const lastObservedAt = Number(observedLeg.lastBrokerObservedAt);
    if (Number.isFinite(lastObservedAt)) {
      if (observedAt < lastObservedAt) return { outcome: 'STALE', group };
      if (observedAt === lastObservedAt) {
        return observedLeg.lastBrokerSnapshotFingerprint === fingerprint
          ? { outcome: 'UNCHANGED', group }
          : { outcome: 'STALE', group };
      }
      if (['FILLED', 'CANCELLED'].includes(String(observedLeg.lastBrokerStatus || '').toUpperCase())) {
        return { outcome: 'UNCHANGED', group };
      }
    }
    if (status === 'PENDING') return { outcome: 'UNCHANGED', group };

    let nextTargetIndex = Math.max(0, ...group.legs.map((leg) => Number(leg.targetIndex) || 0));
    const parentTargetIndex = Number(parent.logicalTargetIndex ?? parent.targetIndex);
    const nextLegs = group.legs.map((leg) => ({ ...leg }));
    nextLegs[parentIndex] = {
      ...parent,
      status: 'SUPERSEDED',
      lifecycleRole: 'PARENT',
      lifecycleTrackingEnabled: true,
      originatingOrderId: String(brokerOrderId),
      lastBrokerObservedAt: observedAt,
      lastBrokerSourceVersion: sourceVersion,
      lastBrokerStatus: status,
      lastBrokerSnapshotFingerprint: fingerprint,
      logicalTargetIndex: parentTargetIndex,
      brokerOrderId: undefined,
      brokerPositionId: undefined,
    };

    for (const fill of normalizedFills) {
      const legId = `${rootLegId}:fill:${encodeURIComponent(fill.positionId)}`;
      const existingIndex = nextLegs.findIndex((leg) => String(leg.legId) === legId);
      const existing = existingIndex >= 0 ? nextLegs[existingIndex] : null;
      const positionIsOpen = fill.isOpen && existing?.status !== 'CLOSED';
      const child = {
        ...(existing || {}),
        legId,
        parentLegId: rootLegId,
        lifecycleRole: 'FILLED_POSITION',
        lifecycleTrackingEnabled: true,
        originatingOrderId: String(brokerOrderId),
        targetIndex: existing?.targetIndex ?? ++nextTargetIndex,
        logicalTargetIndex: parentTargetIndex,
        lots: fill.lots,
        requestedLots: fill.lots,
        executedLots: fill.lots,
        stopLoss: parent.stopLoss ?? group.stopLoss ?? null,
        takeProfit: parent.takeProfit ?? null,
        status: positionIsOpen ? 'OPEN' : 'CLOSED',
        brokerPositionId: fill.positionId,
        brokerOrderId: undefined,
        brokerDealId: fill.dealIds.length === 1 ? fill.dealIds[0] : undefined,
        brokerDealIds: fill.dealIds,
        fillPrice: fill.fillPrice,
        openedAt: existing?.openedAt ?? observedAt,
        ...(!positionIsOpen ? { closedAt: existing?.closedAt ?? observedAt } : {}),
        lastBrokerObservedAt: observedAt,
        lastBrokerSourceVersion: sourceVersion,
      };
      if (existingIndex >= 0) nextLegs[existingIndex] = child;
      else nextLegs.push(child);
    }

    const remainderId = `${rootLegId}:remainder`;
    const previousRemainderIndex = nextLegs.findIndex((leg) => String(leg.legId) === remainderId);
    const shouldRemainPending = status === 'PARTIALLY_FILLED' && remainingLots > tolerance;
    if (shouldRemainPending) {
      const existing = previousRemainderIndex >= 0 ? nextLegs[previousRemainderIndex] : null;
      const remainder = {
        ...(existing || {}),
        legId: remainderId,
        parentLegId: rootLegId,
        lifecycleRole: 'PENDING_REMAINDER',
        lifecycleTrackingEnabled: true,
        originatingOrderId: String(brokerOrderId),
        targetIndex: existing?.targetIndex ?? ++nextTargetIndex,
        logicalTargetIndex: parentTargetIndex,
        lots: Number(remainingLots.toFixed(12)),
        requestedLots: Number(remainingLots.toFixed(12)),
        stopLoss: parent.stopLoss ?? group.stopLoss ?? null,
        takeProfit: parent.takeProfit ?? null,
        status: 'PENDING',
        brokerOrderId: String(brokerOrderId),
        brokerPositionId: undefined,
        lastBrokerObservedAt: observedAt,
        lastBrokerSourceVersion: sourceVersion,
        lastBrokerStatus: status,
        lastBrokerSnapshotFingerprint: fingerprint,
      };
      if (previousRemainderIndex >= 0) nextLegs[previousRemainderIndex] = remainder;
      else nextLegs.push(remainder);
    } else if (previousRemainderIndex >= 0) {
      const remainder = nextLegs[previousRemainderIndex];
      nextLegs[previousRemainderIndex] = {
        ...remainder,
        lots: 0,
        status: status === 'CANCELLED' ? 'CANCELLED' : 'FILLED',
        brokerOrderId: undefined,
        lastBrokerObservedAt: observedAt,
        lastBrokerSourceVersion: sourceVersion,
        lastBrokerStatus: status,
        lastBrokerSnapshotFingerprint: fingerprint,
      };
    }

    group.legs = nextLegs;
    group.status = aggregateGroupStatus(group.legs, group.status);
    group.updatedAt = Number(nowMs);
    const saved = await this.putGroup(group);
    return { outcome: 'APPLIED', group: saved };
  }

  async setGroupStatus(groupId, status, nowMs = Date.now()) {
    const group = await this.getGroup(groupId);
    if (!group) throw new Error('position group not found');
    group.status = String(status);
    group.updatedAt = Number(nowMs);
    return this.putGroup(group);
  }

  async recordBrokerObservation(groupId, legId, observation = {}) {
    const group = await this.getGroup(groupId);
    if (!group) throw new Error('position group not found');
    const index = group.legs.findIndex((leg) => String(leg.legId) === String(legId));
    if (index < 0) throw new Error('position leg not found');
    const observedAt = Number(observation.observedAt);
    const status = String(observation.status || '').trim().toUpperCase();
    if (!(Number.isFinite(observedAt) && observedAt >= 0) || !status || status.length > 80) {
      throw new TypeError('valid broker observation is required');
    }
    const current = group.legs[index];
    if (reconciledTerminal(current)) return { outcome: 'UNCHANGED', group };
    const priorObservedAt = Number(current.lastBrokerObservedAt);
    if (Number.isFinite(priorObservedAt) && observedAt < priorObservedAt) {
      return { outcome: 'STALE', group };
    }
    const sourceVersion = observation.sourceVersion == null ? null : String(observation.sourceVersion).slice(0, 200);
    const snapshotFingerprint = observation.snapshotFingerprint == null ? null : String(observation.snapshotFingerprint).slice(0, 200);
    const dealIds = Array.isArray(observation.dealIds)
      ? [...new Set(observation.dealIds.map((id) => String(id).trim()).filter(Boolean))].slice(0, 100)
      : [];
    if (Number.isFinite(priorObservedAt) && observedAt === priorObservedAt) {
      const same = String(current.lastBrokerStatus || '').toUpperCase() === status
        && (current.lastBrokerSourceVersion ?? null) === sourceVersion
        && (current.lastBrokerSnapshotFingerprint ?? null) === snapshotFingerprint
        && JSON.stringify(current.brokerDealIds || []) === JSON.stringify(dealIds.length ? dealIds : (current.brokerDealIds || []));
      return { outcome: same ? 'UNCHANGED' : 'STALE', group };
    }
    const nextLeg = {
      ...current,
      lastBrokerObservedAt: observedAt,
      lastBrokerStatus: status,
      lastBrokerSourceVersion: sourceVersion,
      lastBrokerSnapshotFingerprint: snapshotFingerprint,
      ...(Object.hasOwn(observation, 'stopLoss') ? { stopLoss: observation.stopLoss == null ? null : Number(observation.stopLoss) } : {}),
      ...(Object.hasOwn(observation, 'takeProfit') ? { takeProfit: observation.takeProfit == null ? null : Number(observation.takeProfit) } : {}),
      ...(dealIds.length ? { brokerDealIds: dealIds } : {}),
    };
    group.legs = group.legs.map((leg, legIndex) => legIndex === index ? nextLeg : { ...leg });
    // Broker observations update one leg's evidence fields only. Use the
    // persistence fast path when the authoritative repository provides it so
    // a snapshot does not rewrite the whole position group, every sibling leg,
    // and the full trade-state payload on every scan.
    if (this.persistence && this.workspaceId && typeof this.persistence.recordBrokerObservation === 'function') {
      const result = await this.persistence.recordBrokerObservation(this.workspaceId, group.id, legId, {
        observedAt, sourceVersion, status, snapshotFingerprint, dealIds,
        ...(Object.hasOwn(observation, 'stopLoss') ? { stopLoss: nextLeg.stopLoss } : {}),
        ...(Object.hasOwn(observation, 'takeProfit') ? { takeProfit: nextLeg.takeProfit } : {}),
      });
      if (result?.outcome === 'STALE') return { outcome: 'STALE', group };
      await this.putLocalGroup(groupKey(group.id), group);
      return { outcome: 'APPLIED', group };
    }
    return { outcome: 'APPLIED', group: await this.putGroup(group) };
  }
}

export class TradeStateCoordinator {
  constructor(store, { correlationWindowMs = 120000 } = {}) {
    if (!store?.listActive) throw new TypeError('TradeStateStore is required');
    this.store = store;
    this.correlationWindowMs = Number(correlationWindowMs);
  }

  async correlate(event, interpretation, nowMs = Date.now()) {
    return correlateTradingEvent({
      event,
      interpretation,
      activeGroups: await this.store.listActive(),
      nowMs,
      correlationWindowMs: this.correlationWindowMs,
    });
  }
}
