import { buildExecutionPlan } from '../execution/execution_plan.js';
import { evaluateAccountPolicy } from '../execution/account_policy.js';
import { buildManagementActions } from '../execution/position_group.js';
import { buildEditedSignalManagement } from '../execution/source_edit_management.js';
import { scaleFollowerAction } from '../followers/account_follower_fanout.js';

function normalizeAccount(account = {}) {
  const sizingMode = account.sizingMode || (() => {
    const legacy = String(account.lot_sizing_type || '').toLowerCase();
    if (legacy === 'fixed') return 'FIXED_LOTS';
    if (legacy === 'adaptive_percent') return 'ADAPTIVE_PERCENT';
    if (legacy === 'symbol_equivalent') return 'SYMBOL_EQUIVALENT';
    if (legacy === 'balance_percent') return 'BALANCE_PERCENT';
    if (legacy === 'risk_percent') return 'RISK_PERCENT';
    if (legacy === 'equity_risk_percent') return 'EQUITY_RISK_PERCENT';
    if (legacy === 'balance_risk_percent') return 'BALANCE_RISK_PERCENT';
    if (legacy === 'fixed_risk') return 'FIXED_RISK';
    return undefined;
  })();

  const lotSizingConfig = account.lot_sizing_config ?? account.lotSizingConfig ?? {};
  const accountRiskMode = String(lotSizingConfig.riskMode ?? lotSizingConfig.risk_mode ?? 'percent').toLowerCase();
  const followerLink = account.followerLink;
  const followerRiskMode = String(followerLink?.risk_mode ?? followerLink?.riskMode ?? '').toLowerCase();
  const independentlyRiskSized = ['fixed_risk', 'equity_percent', 'balance_percent'].includes(followerRiskMode);
  const followerSizingMode = followerRiskMode === 'fixed_risk' ? 'FIXED_RISK'
    : followerRiskMode === 'equity_percent' ? 'EQUITY_RISK_PERCENT'
      : followerRiskMode === 'balance_percent' ? 'BALANCE_RISK_PERCENT'
        : sizingMode;

  return {
    ...account,
    sizingMode: followerLink ? followerSizingMode : sizingMode,
    fixedLots: account.fixedLots ?? (String(account.lot_sizing_type || '').toLowerCase() === 'fixed' ? account.lot_value : undefined),
    referenceLots: account.referenceLots ?? (['adaptive_percent','symbol_equivalent','balance_percent'].includes(String(account.lot_sizing_type || '').toLowerCase()) ? account.lot_value : undefined),
    adaptivePercent: account.adaptivePercent ?? account.lot_sizing_config?.percent ?? account.lotSizingConfig?.percent,
    riskPercent: independentlyRiskSized ? (followerLink.risk_percent ?? followerLink.riskPercent) : (accountRiskMode === 'fixed_cash' ? undefined : (account.riskPercent ?? account.risk_percent ?? (['RISK_PERCENT', 'EQUITY_RISK_PERCENT', 'BALANCE_RISK_PERCENT'].includes(sizingMode) ? account.lot_value : undefined))),
    riskAmount: independentlyRiskSized ? (followerLink.risk_amount ?? followerLink.riskAmount) : (account.riskAmount ?? account.risk_amount ?? (accountRiskMode === 'fixed_cash' ? account.lot_value : undefined)),
    riskBasis: independentlyRiskSized
      ? (followerRiskMode === 'balance_percent' ? 'balance' : followerRiskMode === 'equity_percent' ? 'equity' : (followerLink.risk_basis ?? followerLink.riskBasis ?? account.riskBasis ?? account.risk_basis))
      : (lotSizingConfig.riskBasis ?? lotSizingConfig.risk_basis ?? account.riskBasis ?? account.risk_basis),
    safetyPolicy: account.safetyPolicy || account.safety_policy || { enabled: true, killSwitch: false },
    fastEntryPolicy: { enabled: true, mode: 'execute_immediately', locked: true },
  };
}

function applyFollowerLotPolicy(plan, account) {
  const link = account?.followerLink;
  const followerId = String(account?.id ?? '').trim();
  if (!link || !followerId || !Array.isArray(plan?.actions)) return plan;
  const riskMode = String(link.risk_mode ?? link.riskMode ?? '').toLowerCase();
  const independentlyRiskSized = ['fixed_risk', 'equity_percent', 'balance_percent'].includes(riskMode);
  const actions = plan.actions.map((action) => independentlyRiskSized
    ? { ...action }
    : scaleFollowerAction(action, { ...link, followerAccountId: followerId }));
  const legs = Array.isArray(plan.group?.legs)
    ? plan.group.legs.map((leg) => {
      if (leg?.lots == null || independentlyRiskSized) return { ...leg };
      const scaled = scaleFollowerAction({ type: 'OPEN_POSITION', lots: leg.lots }, { ...link, followerAccountId: followerId });
      return { ...leg, lots: scaled.lots };
    })
    : plan.group?.legs;
  return { ...plan, actions, group: plan.group ? { ...plan.group, legs } : plan.group };
}

function simulationActions(actions = []) {
  return actions.map((action) => ({ ...action, simulated: true }));
}

function floorLotsToStep(value, step = 0.01) {
  const numeric = Number(value);
  const volumeStep = Number(step);
  if (!(numeric >= 0) || !(volumeStep > 0)) return undefined;
  const text = String(volumeStep);
  const precision = text.includes('.') ? text.split('.')[1].length : 0;
  return Number((Math.floor((numeric / volumeStep) + 1e-12) * volumeStep).toFixed(precision));
}

function buildPlannedSimulationManagementActions(group, management) {
  const plannedLegs = Array.isArray(group?.legs)
    ? group.legs.filter((leg) => leg?.status === 'PLANNED' && leg?.legId)
    : [];
  if (plannedLegs.length === 0) return [];

  if (management?.type === 'MOVE_SL_TO_BE') {
    if (!Number.isFinite(Number(group.entryPrice))) throw new Error('entryPrice is required for break-even');
    return plannedLegs.map((leg) => ({
      type: 'MODIFY_POSITION',
      legId: leg.legId,
      targetIndex: leg.targetIndex,
      symbol: group.symbol,
      stopLoss: Number(group.entryPrice),
    }));
  }

  if (management?.type === 'MOVE_SL') {
    const stopLoss = Number(management.stopLoss);
    if (!Number.isFinite(stopLoss)) throw new Error('finite stopLoss is required');
    return plannedLegs.map((leg) => ({
      type: 'MODIFY_POSITION',
      legId: leg.legId,
      targetIndex: leg.targetIndex,
      symbol: group.symbol,
      stopLoss,
    }));
  }

  if (management?.type === 'CHANGE_TP') {
    const takeProfit = Number(management.takeProfit);
    if (!Number.isFinite(takeProfit)) throw new Error('finite takeProfit is required');
    const targetIndex = management.targetIndex == null ? null : Number(management.targetIndex);
    const matchingLegs = targetIndex == null
      ? plannedLegs
      : plannedLegs.filter((leg) => Number(leg.targetIndex) === targetIndex);
    return matchingLegs.map((leg) => ({
      type: 'MODIFY_POSITION',
      legId: leg.legId,
      targetIndex: leg.targetIndex,
      symbol: group.symbol,
      takeProfit,
    }));
  }

  if (management?.type === 'CLOSE_PARTIAL') {
    const fraction = Number(management.fraction);
    const volumeStep = Number(management.volumeStep || 0.01);
    if (!(fraction > 0 && fraction <= 1)) throw new Error('partial-close fraction must be > 0 and <= 1');
    if (!(volumeStep > 0)) throw new Error('partial-close volumeStep must be positive');
    return plannedLegs.map((leg) => {
      let lots;
      if (leg.lots != null) {
        lots = floorLotsToStep(Number(leg.lots) * fraction, volumeStep);
        if (!(lots > 0) || lots >= Number(leg.lots)) {
          throw new Error('partial-close volume is not representable without full close');
        }
      }
      return {
        type: 'CLOSE_PARTIAL',
        legId: leg.legId,
        targetIndex: leg.targetIndex,
        symbol: group.symbol,
        fraction,
        lots,
      };
    });
  }

  if (management?.type === 'CANCEL_PENDING') {
    const orderType = String(group?.orderType || '').toUpperCase();
    if (!orderType || orderType === 'MARKET') return [];
    return plannedLegs.map((leg) => ({
      type: 'CANCEL_PENDING',
      legId: leg.legId,
      targetIndex: leg.targetIndex,
      symbol: group.symbol,
      orderType,
    }));
  }

  return [];
}

function buildSimulationManagementActions(group, management) {
  const brokerBound = buildManagementActions(group, management);
  if (brokerBound.length > 0) return brokerBound;
  if (['CLOSE', 'CLOSE_ALL', 'CLOSE_PARTIAL', 'CANCEL_PENDING'].includes(management?.type)
    && (management.brokerPositionId ?? management.broker_position_id ?? management.positionId ?? management.position_id
      ?? management.brokerOrderId ?? management.broker_order_id ?? management.orderId ?? management.order_id)) return [];
  return buildPlannedSimulationManagementActions(group, management);
}

function plannedStateGroup(plan, { event, eventId, account, nowMs }) {
  const riskPlan = plan?.logicalTakeProfits
    ? { ...(plan.risk && typeof plan.risk === 'object' ? plan.risk : {}), logicalTakeProfits: [...plan.logicalTakeProfits] }
    : plan.risk ?? null;
  return {
    ...plan.group,
    id: plan.group.id,
    workspaceId: event.workspace_hint ?? account.workspace_id ?? null,
    tradeAccountId: account.id,
    sourceEventId: eventId ?? null,
    sourceInstanceId: String(event?.source?.instance_id ?? ''),
    sourceEventIds: event?.external_event_id != null ? [String(event.external_event_id)] : [],
    threadId: event?.thread?.thread_id != null ? String(event.thread.thread_id) : null,
    incomplete: Boolean(plan?.group?.incomplete ?? false) || Boolean(plan?.intent?.incomplete ?? false),
    positionMode: account.positionMode || account.position_mode || 'HEDGED',
    riskPlan,
    policySnapshot: plan.policy ?? null,
    createdAt: nowMs,
    updatedAt: nowMs,
  };
}

function finitePositive(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

function fastCompletionProtectionReference(group, currentMarketPrice) {
  return finitePositive(currentMarketPrice)
    ?? finitePositive(group?.entryPrice)
    ?? finitePositive(group?.entry?.executedPrice)
    ?? finitePositive(group?.legs?.find((leg) => leg?.status === 'OPEN')?.fillPrice);
}

function protectionValueValidAtMarket(side, kind, value, currentMarketPrice) {
  const price = finitePositive(value);
  const market = finitePositive(currentMarketPrice);
  if (price == null || market == null) return price != null;
  if (kind === 'stopLoss') return side === 'BUY' ? price < market : price > market;
  if (kind === 'takeProfit') return side === 'BUY' ? price > market : price < market;
  return false;
}

function hasStandaloneCompletionIntent(intent = {}) {
  const symbol = String(intent?.symbol?.canonical ?? intent?.symbol ?? '').trim();
  const side = String(intent?.side ?? '').trim().toUpperCase();
  const stopLoss = finitePositive(intent?.stopLoss);
  const takeProfits = Array.isArray(intent?.takeProfits)
    ? intent.takeProfits.map(finitePositive).filter((value) => value != null)
    : [];
  return Boolean(symbol) && ['BUY', 'SELL'].includes(side) && stopLoss != null && takeProfits.length > 0;
}

function progressiveFastIntent(existing = {}, incoming = {}) {
  const existingStopLoss = finitePositive(existing.stopLoss)
    ?? finitePositive(existing.legs?.find((leg) => finitePositive(leg?.stopLoss) != null)?.stopLoss);
  const incomingStopLoss = finitePositive(incoming?.stopLoss);

  const existingTakeProfits = (existing.legs || [])
    .slice()
    .sort((a, b) => Number(a?.targetIndex ?? 0) - Number(b?.targetIndex ?? 0))
    .map((leg) => finitePositive(leg?.takeProfit))
    .filter((value) => value != null);
  const incomingTakeProfits = Array.isArray(incoming?.takeProfits)
    ? incoming.takeProfits.map(finitePositive).filter((value) => value != null)
    : [];

  const stopLoss = incomingStopLoss ?? existingStopLoss ?? null;
  const takeProfits = incomingTakeProfits.length ? incomingTakeProfits : existingTakeProfits;

  return {
    ...incoming,
    stopLoss,
    takeProfits,
    incomplete: !(stopLoss != null && takeProfits.length > 0),
  };
}

function prepareFastCompletionIntent(existing, intent, currentMarketPrice) {
  const references = [
    finitePositive(currentMarketPrice),
    finitePositive(existing?.entryPrice),
    finitePositive(existing?.entry?.executedPrice),
    finitePositive(existing?.legs?.find((leg) => leg?.status === 'OPEN')?.fillPrice),
  ].filter((value) => value != null);
  if (references.length === 0) {
    return { intent, logicalTakeProfits: null, passedTakeProfitIndexes: [] };
  }
  const side = String(intent.side || existing?.side || '').toUpperCase();
  const incomingStopLoss = finitePositive(intent?.stopLoss);
  const stopValid = incomingStopLoss == null
    || references.every((reference) => protectionValueValidAtMarket(side, 'stopLoss', incomingStopLoss, reference));
  const completionProtectionSkips = [];
  let changed = incomingStopLoss != null && !stopValid;
  if (incomingStopLoss != null && !stopValid) {
    completionProtectionSkips.push({ field: 'stopLoss', code: 'SL_SKIPPED_INVALID_COMPLETION_GEOMETRY' });
  }
  const passedIndexes = [];
  const originalTakeProfits = Array.isArray(intent?.takeProfits) ? [...intent.takeProfits] : [];
  const takeProfits = originalTakeProfits.map((value, index) => {
    if (finitePositive(value) == null || references.every((reference) => protectionValueValidAtMarket(side, 'takeProfit', value, reference))) return value;
    changed = true;
    const targetIndex = index + 1;
    const currentPrice = finitePositive(currentMarketPrice);
    const passedAtMarket = finitePositive(value) != null && currentPrice != null
      && !protectionValueValidAtMarket(side, 'takeProfit', value, currentPrice);
    completionProtectionSkips.push({
      field: 'takeProfits',
      targetIndex,
      code: passedAtMarket ? `TP${targetIndex}_SKIPPED_PASSED_MARKET` : `TP${targetIndex}_SKIPPED_INVALID_COMPLETION_GEOMETRY`,
    });
    if (passedAtMarket) passedIndexes.push(targetIndex);
    return null;
  });
  if (!changed) return { intent, logicalTakeProfits: null, protectionSkips: [], passedTakeProfitIndexes: [] };

  let passedPrefixLength = 0;
  while (passedIndexes.includes(passedPrefixLength + 1)) passedPrefixLength += 1;
  const entryReference = finitePositive(intent.entry?.value)
    ?? finitePositive(intent.entry?.referencePrice)
    ?? finitePositive(existing?.entryPrice)
    ?? finitePositive(existing?.entry?.executedPrice)
    ?? finitePositive(existing?.legs?.find((leg) => leg?.status === 'OPEN')?.fillPrice)
    ?? (intent.entry?.kind === 'RANGE' ? (side === 'SELL'
      ? finitePositive(intent.entry.min) : finitePositive(intent.entry.max)) : null)
    ?? references[0];
  const breakEvenStop = passedPrefixLength > 1
    ? finitePositive(intent.takeProfits[passedPrefixLength - 2]) ?? entryReference
    : passedPrefixLength === 1 ? entryReference : null;

  return {
    intent: {
      ...intent,
      takeProfits,
      preserveTakeProfitSlots: true,
      ...(breakEvenStop == null ? { stopLoss: stopValid ? intent.stopLoss : null } : { stopLoss: breakEvenStop }),
    },
    logicalTakeProfits: originalTakeProfits.map((value) =>
      protectionValueValidAtMarket(side, 'takeProfit', value, entryReference) ? finitePositive(value) : null),
    protectionSkips: completionProtectionSkips,
    passedTakeProfitIndexes: passedIndexes,
  };
}

function fastCompletionOpenForTarget(desired, desiredLeg, targetIndex, plannedOpenByTarget) {
  const planned = plannedOpenByTarget.get(targetIndex);
  if (planned) return planned;
  if (desiredLeg.takeProfitPlaceholder !== true) return null;
  return {
    type: 'OPEN_POSITION',
    legId: desiredLeg.legId,
    targetIndex,
    side: desired.side,
    orderType: desired.orderType,
    symbol: desired.symbol,
    entry: desired.entry,
    lots: desiredLeg.lots,
    stopLoss: desiredLeg.stopLoss,
    takeProfit: null,
  };
}

function reconcilePlannedFastEntry(existing, plan, { event, eventId, account, nowMs, currentMarketPrice, passedTakeProfitIndexes = [] }) {
  const desired = plannedStateGroup({ ...plan, intent: plan.intent }, {
    event,
    eventId,
    account,
    nowMs,
  });
  desired.id = existing.id;
  desired.createdAt = existing.createdAt ?? nowMs;
  const preservedEntryPrice = finitePositive(existing.entryPrice)
    ?? finitePositive(existing.entry?.executedPrice)
    ?? finitePositive(existing.legs?.find((leg) => leg?.status === 'OPEN')?.fillPrice);
  if (preservedEntryPrice != null) desired.entryPrice = preservedEntryPrice;
  if (existing.entry && typeof existing.entry === 'object') desired.entry = { ...existing.entry };
  desired.sourceEventIds = [...new Set([
    ...(existing.sourceEventIds || []).map(String),
    ...(event?.external_event_id != null ? [String(event.external_event_id)] : []),
  ])];
  desired.incomplete = Boolean(plan.intent?.incomplete);
  if (Array.isArray(plan.logicalTakeProfits)) {
    desired.riskPlan = {
      ...(desired.riskPlan && typeof desired.riskPlan === 'object' ? desired.riskPlan : {}),
      ...(existing.riskPlan && typeof existing.riskPlan === 'object' ? existing.riskPlan : {}),
      logicalTakeProfits: [...plan.logicalTakeProfits],
    };
  }

  const existingByTarget = new Map(
    (existing.legs || [])
      .map((leg) => [Number(leg?.targetIndex ?? 0), leg])
      .filter(([index]) => Number.isInteger(index) && index >= 1),
  );
  const plannedOpenByTarget = new Map(
    (plan.actions || [])
      .filter((action) => action?.type === 'OPEN_POSITION')
      .map((action) => [Number(action?.targetIndex ?? 0), action])
      .filter(([index]) => Number.isInteger(index) && index >= 1),
  );

  const currentPrice = finitePositive(currentMarketPrice);
  const side = String(desired.side || '').toUpperCase();
  const passedTargetIndexes = new Set(passedTakeProfitIndexes.map(Number));
  const updateIdentity = String(eventId || event?.external_event_id || nowMs || 'update');
  const actions = [];
  const nextLegs = [];

  for (const desiredLeg of desired.legs || []) {
    const targetIndex = Number(desiredLeg?.targetIndex ?? 0);
    if (!Number.isInteger(targetIndex) || targetIndex < 1) continue;
    const existingLeg = existingByTarget.get(targetIndex) || null;

    if (String(existingLeg?.status || '').toUpperCase() === 'CLOSED') {
      nextLegs.push({ ...existingLeg });
      continue;
    }

    if (passedTargetIndexes.has(targetIndex)) {
      const hasBrokerBinding = Boolean(existingLeg?.brokerPositionId || existingLeg?.brokerOrderId);
      const existingStatus = String(existingLeg?.status || '').toUpperCase();
      if (existingStatus === 'CLOSED') {
        nextLegs.push({ ...existingLeg });
        continue;
      }
      if (!existingLeg || !hasBrokerBinding) {
        nextLegs.push({
          ...(existingLeg || {}),
          ...desiredLeg,
          ...(existingLeg?.legId ? { legId: existingLeg.legId } : {}),
          brokerPositionId: existingLeg?.brokerPositionId ?? null,
          brokerOrderId: existingLeg?.brokerOrderId ?? null,
          status: 'SKIPPED',
          takeProfit: null,
          skipReason: 'TP_ALREADY_PASSED',
        });
        continue;
      }
      // A bound, active starter can still receive its safe SL progression,
      // while the crossed TP itself is never applied to that broker position.
    }

    const stopValid = desiredLeg.stopLoss == null
      || protectionValueValidAtMarket(side, 'stopLoss', desiredLeg.stopLoss, currentPrice);
    const targetValid = !passedTargetIndexes.has(targetIndex) && (desiredLeg.takeProfit == null
      || protectionValueValidAtMarket(side, 'takeProfit', desiredLeg.takeProfit, currentPrice));

    if (existingLeg) {
      const hasBrokerBinding = Boolean(existingLeg.brokerPositionId || existingLeg.brokerOrderId);
      const status = String(existingLeg.status || '').toUpperCase();
      // A failed/planned/cancelled fast leg has no broker identity to modify.
      // Reuse its durable leg identity but issue a fresh open action so the
      // complete signal can recover the missing first leg without duplicating
      // a genuinely closed broker position.
      if (!hasBrokerBinding && status !== 'CLOSED') {
        const open = fastCompletionOpenForTarget(desired, desiredLeg, targetIndex, plannedOpenByTarget);
        if (open) {
          const stopValidForRetry = open.stopLoss == null
            || protectionValueValidAtMarket(side, 'stopLoss', open.stopLoss, currentPrice);
          const targetValidForRetry = open.takeProfit == null
            || protectionValueValidAtMarket(side, 'takeProfit', open.takeProfit, currentPrice);
          if (!stopValidForRetry || !targetValidForRetry
              || (open.takeProfit == null && open.stopLoss == null)) {
            nextLegs.push({ ...existingLeg });
            continue;
          }
          const retryOpen = {
            ...open,
            legId: existingLeg.legId,
            idempotencyKey: `${existing.id}:leg:${targetIndex}:retry:${updateIdentity}`,
          };
          nextLegs.push({
            ...desiredLeg,
            legId: existingLeg.legId,
            brokerPositionId: null,
            brokerOrderId: null,
            status: 'PLANNED',
          });
          actions.push(retryOpen);
          continue;
        }
      }
      const mergedLeg = {
        ...existingLeg,
        ...desiredLeg,
        legId: existingLeg.legId,
        brokerPositionId: existingLeg.brokerPositionId,
        brokerOrderId: existingLeg.brokerOrderId,
        status: existingLeg.status,
      };
      if (!stopValid) mergedLeg.stopLoss = existingLeg.stopLoss ?? null;
      if (!targetValid) mergedLeg.takeProfit = existingLeg.takeProfit ?? null;
      nextLegs.push(mergedLeg);

      const modify = {
        type: 'MODIFY_POSITION',
        legId: existingLeg.legId,
        brokerPositionId: existingLeg.brokerPositionId,
        symbol: desired.symbol,
        targetIndex,
        idempotencyKey: `${existing.id}:leg:${targetIndex}:enrich:${updateIdentity}`,
      };
      if (stopValid && desiredLeg.stopLoss != null && Number(existingLeg.stopLoss) !== Number(desiredLeg.stopLoss)) {
        modify.stopLoss = desiredLeg.stopLoss;
      }
      if (targetValid && desiredLeg.takeProfit != null && Number(existingLeg.takeProfit) !== Number(desiredLeg.takeProfit)) {
        modify.takeProfit = desiredLeg.takeProfit;
      }
      if (Object.hasOwn(modify, 'stopLoss') || Object.hasOwn(modify, 'takeProfit')) actions.push(modify);
      continue;
    }

    const open = fastCompletionOpenForTarget(desired, desiredLeg, targetIndex, plannedOpenByTarget);
    if (!open) continue;
    const stopValidForOpen = open.stopLoss == null
      || protectionValueValidAtMarket(side, 'stopLoss', open.stopLoss, currentPrice);
    const targetValidForOpen = open.takeProfit == null
      || protectionValueValidAtMarket(side, 'takeProfit', open.takeProfit, currentPrice);
    if (!stopValidForOpen || !targetValidForOpen) continue;
    const executableTp = targetValidForOpen ? open.takeProfit ?? null : null;
    if (executableTp == null && open.stopLoss == null) continue;

    nextLegs.push(desiredLeg);
    actions.push({
      ...open,
      idempotencyKey: `${existing.id}:leg:${targetIndex}`,
    });
  }

  // Never discard an already-live leg merely because a later partial update
  // did not mention that target. Existing broker positions remain authoritative.
  for (const existingLeg of existing.legs || []) {
    const targetIndex = Number(existingLeg?.targetIndex ?? 0);
    if (!Number.isInteger(targetIndex) || targetIndex < 1) continue;
    if (!nextLegs.some((leg) => Number(leg?.targetIndex ?? 0) === targetIndex)) {
      nextLegs.push({ ...existingLeg });
    }
  }
  nextLegs.sort((a, b) => Number(a?.targetIndex ?? 0) - Number(b?.targetIndex ?? 0));
  desired.legs = nextLegs;

  return { group: desired, actions };
}

function managementAuditGroup(group, event, nowMs, management = null) {
  const next = {
    ...group,
    legs: Array.isArray(group?.legs) ? group.legs.map((leg) => ({ ...leg })) : [],
    sourceEventIds: [...new Set([
      ...(group.sourceEventIds || []).map(String),
      ...(event?.external_event_id != null ? [String(event.external_event_id)] : []),
    ])],
    updatedAt: Number(nowMs),
  };

  if (management?.type === 'TARGET_HIT') {
    const hitIndex = Number(management.targetIndex);
    if (Number.isInteger(hitIndex) && hitIndex >= 1) {
      next.legs = next.legs.map((leg) => {
        const targetIndex = Number(leg.targetIndex);
        if (!Number.isInteger(targetIndex) || targetIndex > hitIndex) return leg;
        if (finitePositive(leg.takeProfit) == null) return leg;
        return {
          ...leg,
          status: 'CLOSED',
          lots: 0,
          closedAt: leg.closedAt ?? Number(nowMs),
        };
      });
      if (!next.legs.some((leg) => ['OPEN', 'PENDING', 'PLANNED'].includes(String(leg.status).toUpperCase()))) {
        next.status = 'CLOSED';
      }
    }
  }

  return next;
}

async function orchestrateMatchedManagement({
  event,
  interpretation,
  nowMs,
  correlation,
  stateStore,
  accountProvider,
  refreshPendingOrderLifecycle,
}) {
  const base = { executionEnabled: false, actions: [] };
  const loaded = await loadMatchedFastGroups(correlation, stateStore);
  if (!loaded.ok) {
    return { ...base, status: 'BLOCKED', correlation, accounts: [], reason: loaded.reason };
  }

  const matchedAccountIds = [...new Set(loaded.groups.map((group) => String(group.tradeAccountId ?? '')).filter(Boolean))];
  const accounts = await accountProvider(event.workspace_hint, event, interpretation, { matchedAccountIds });
  const accountById = new Map((Array.isArray(accounts) ? accounts : [])
    .map((account) => [String(account?.id ?? ''), account])
    .filter(([id]) => Boolean(id)));

  for (const matchedGroup of loaded.groups) {
    if (!accountById.has(String(matchedGroup.tradeAccountId ?? ''))) {
      return { ...base, status: 'BLOCKED', correlation, accounts: [], reason: 'MATCHED_ACCOUNT_NOT_FOUND' };
    }
  }

  const results = [];
  const stagedGroups = [];

  for (const persistedGroup of loaded.groups) {
    let matchedGroup = persistedGroup;
    const account = normalizeAccount(accountById.get(String(matchedGroup.tradeAccountId)));
    if (account.execution_enabled !== true && account.executionEnabled !== true) {
      results.push({ accountId: account.id, status: 'SKIPPED', reason: 'EXECUTION_DISABLED', actions: [] });
      continue;
    }

    if (interpretation.management?.type === 'TARGET_HIT' && account.safetyPolicy?.autoTpProtection !== true) {
      results.push({ accountId: account.id, status: 'SKIPPED', reason: 'AUTO_TP_PROTECTION_DISABLED', actions: [] });
      continue;
    }

    const policy = evaluateAccountPolicy(account.safetyPolicy, {
      symbol: matchedGroup.symbol,
      actionKind: 'REDUCE_RISK',
    });
    if (!policy.allowed) {
      results.push({ accountId: account.id, status: 'BLOCKED', policy, actions: [] });
      continue;
    }

    const managementType = String(interpretation.management?.type || '').toUpperCase();
    const needsFreshPendingState = ['CLOSE', 'CLOSE_ALL', 'CANCEL_PENDING'].includes(managementType)
      && (matchedGroup.legs || []).some((leg) => String(leg?.status || '').toUpperCase() === 'PENDING' && leg?.brokerOrderId);
    const requiresLifecycleRefresh = ['CLOSE', 'CLOSE_ALL', 'CANCEL_PENDING'].includes(managementType)
      && (matchedGroup.legs || []).some((leg) => String(leg?.status || '').toUpperCase() === 'PENDING'
        && leg?.brokerOrderId && leg?.lifecycleTrackingEnabled === true);
    let lifecycleRefreshFailed = false;
    let lifecycleRefreshError = null;
    if (requiresLifecycleRefresh && typeof refreshPendingOrderLifecycle !== 'function') {
      lifecycleRefreshFailed = true;
      lifecycleRefreshError = 'LIFECYCLE_REFRESH_PROVIDER_UNAVAILABLE';
    } else if (needsFreshPendingState && typeof refreshPendingOrderLifecycle === 'function') {
      try {
        const refreshed = await refreshPendingOrderLifecycle({ group: matchedGroup, account, nowMs });
        if (refreshed?.id && String(refreshed.id) === String(matchedGroup.id)) matchedGroup = refreshed;
        else if (requiresLifecycleRefresh) {
          lifecycleRefreshFailed = true;
          lifecycleRefreshError = 'LIFECYCLE_REFRESH_GROUP_MISMATCH';
        }
      } catch (error) {
        lifecycleRefreshFailed = true;
        lifecycleRefreshError = String(error?.code || error?.message || 'LIFECYCLE_REFRESH_FAILED')
          .replace(/https?:\/\/\S+/gi, '[url]')
          .replace(/bearer\s+\S+/gi, 'Bearer [redacted]')
          .slice(0, 180);
      }
    }
    if (lifecycleRefreshFailed) {
      results.push({
        accountId: account.id,
        status: 'BLOCKED',
        reason: 'PENDING_LIFECYCLE_REFRESH_UNAVAILABLE',
        error: lifecycleRefreshError,
        policy,
        actions: [],
      });
      continue;
    }

    let actions;
    try {
      actions = buildSimulationManagementActions(matchedGroup, interpretation.management);
    } catch (error) {
      results.push({
        accountId: account.id,
        status: 'BLOCKED',
        reason: 'MANAGEMENT_ACTION_INVALID',
        error: error.message,
        policy,
        actions: [],
      });
      continue;
    }

    if (!Array.isArray(actions) || actions.length === 0) {
      const protectionAlreadyApplied = ['TARGET_HIT', 'MOVE_SL_TO_BE'].includes(String(interpretation.management?.type || '').toUpperCase());
      if (protectionAlreadyApplied) {
        stagedGroups.push(managementAuditGroup(matchedGroup, event, nowMs, interpretation.management));
        results.push({
          accountId: account.id,
          status: 'SKIPPED',
          reason: interpretation.management?.type === 'TARGET_HIT'
            ? 'TARGET_PROTECTION_ALREADY_APPLIED'
            : 'BREAK_EVEN_ALREADY_APPLIED',
          policy,
          actions: [],
        });
        continue;
      }
      results.push({
        accountId: account.id,
        status: 'BLOCKED',
        reason: 'MANAGEMENT_ACTION_UNAVAILABLE',
        policy,
        actions: [],
      });
      continue;
    }

    stagedGroups.push(managementAuditGroup(matchedGroup, event, nowMs, interpretation.management));
    results.push({
      accountId: account.id,
      status: 'READY',
      groupId: matchedGroup.id,
      policy,
      actions: simulationActions(actions),
    });
  }

  for (const group of stagedGroups) {
    await stateStore.putGroup(group);
  }

  return {
    ...base,
    status: 'SIMULATED',
    correlation,
    accounts: results,
  };
}

async function orchestrateMatchedEdit({
  event,
  interpretation,
  nowMs,
  correlation,
  stateStore,
  accountProvider,
}) {
  const base = { executionEnabled: false, actions: [] };
  const loaded = await loadMatchedFastGroups(correlation, stateStore);
  if (!loaded.ok) {
    return { ...base, status: 'BLOCKED', correlation, accounts: [], reason: loaded.reason };
  }

  const accounts = await accountProvider(event.workspace_hint, event, interpretation);
  const accountById = new Map((Array.isArray(accounts) ? accounts : [])
    .map((account) => [String(account?.id ?? ''), account])
    .filter(([id]) => Boolean(id)));

  for (const matchedGroup of loaded.groups) {
    if (!accountById.has(String(matchedGroup.tradeAccountId ?? ''))) {
      return { ...base, status: 'BLOCKED', correlation, accounts: [], reason: 'MATCHED_ACCOUNT_NOT_FOUND' };
    }
  }

  const diffs = loaded.groups.map((matchedGroup) => ({
    matchedGroup,
    diff: buildEditedSignalManagement(matchedGroup, interpretation.intent, { rawText: event.text }),
  }));
  const unsafe = diffs.find(({ diff }) => diff.status === 'NEEDS_REVIEW');
  if (unsafe) {
    return {
      ...base,
      status: 'NEEDS_REVIEW',
      correlation,
      accounts: [],
      reason: unsafe.diff.reason || 'EDIT_MANAGEMENT_UNSAFE',
    };
  }

  const results = [];
  const stagedGroups = [];
  for (const { matchedGroup, diff } of diffs) {
    const account = normalizeAccount(accountById.get(String(matchedGroup.tradeAccountId)));
    if (account.execution_enabled !== true && account.executionEnabled !== true) {
      results.push({ accountId: account.id, status: 'SKIPPED', reason: 'EXECUTION_DISABLED', actions: [] });
      continue;
    }

    if (diff.status === 'NO_ACTION') {
      results.push({ accountId: account.id, status: 'SKIPPED', reason: diff.reason, actions: [] });
      continue;
    }

    const policy = evaluateAccountPolicy(account.safetyPolicy, {
      symbol: matchedGroup.symbol,
      actionKind: 'REDUCE_RISK',
    });
    if (!policy.allowed) {
      results.push({ accountId: account.id, status: 'BLOCKED', policy, actions: [] });
      continue;
    }

    stagedGroups.push(managementAuditGroup(matchedGroup, event, nowMs));
    results.push({
      accountId: account.id,
      status: 'READY',
      groupId: matchedGroup.id,
      policy,
      actions: simulationActions(diff.actions),
    });
  }

  for (const group of stagedGroups) {
    await stateStore.putGroup(group);
  }

  return {
    ...base,
    status: 'SIMULATED',
    correlation,
    accounts: results,
  };
}

function matchedFastGroupIds(correlation = {}) {
  if (Array.isArray(correlation.groupIds) && correlation.groupIds.length) {
    return [...new Set(correlation.groupIds.map(String).filter(Boolean))];
  }
  return correlation.groupId != null && String(correlation.groupId) !== ''
    ? [String(correlation.groupId)]
    : [];
}

async function loadMatchedFastGroups(correlation, stateStore) {
  if (!stateStore?.getGroup) {
    return { ok: false, reason: 'MATCHED_GROUP_STORE_UNAVAILABLE', groups: [] };
  }
  const groupIds = matchedFastGroupIds(correlation);
  if (groupIds.length === 0) {
    return { ok: false, reason: 'MATCHED_GROUP_NOT_FOUND', groups: [] };
  }

  const groups = [];
  const accountIds = new Set();
  for (const groupId of groupIds) {
    const group = await stateStore.getGroup(groupId);
    if (!group) return { ok: false, reason: 'MATCHED_GROUP_NOT_FOUND', groups: [] };
    const accountId = String(group.tradeAccountId ?? '');
    if (!accountId || accountIds.has(accountId)) {
      return { ok: false, reason: 'AMBIGUOUS_MATCHED_ACCOUNT_GROUPS', groups: [] };
    }
    accountIds.add(accountId);
    groups.push(group);
  }

  return { ok: true, groups };
}

function isRiskSizedAccount(account = {}) {
  return ['RISK_PERCENT', 'EQUITY_RISK_PERCENT', 'BALANCE_RISK_PERCENT', 'FIXED_RISK'].includes(String(account?.sizingMode ?? account?.sizing_mode ?? account?.lot_sizing_type ?? '').trim().toUpperCase())
    || ['fixed_risk', 'equity_percent', 'balance_percent'].includes(String(account?.followerLink?.risk_mode ?? account?.followerLink?.riskMode ?? '').trim().toLowerCase());
}

function needsPlanningMarketPrice(account = {}, intent = {}) {
  const sizingMode = String(account?.sizingMode ?? '').trim().toUpperCase();
  const takeProfits = Array.isArray(intent?.takeProfits) ? intent.takeProfits : [];
  const declaredOrderType = String(intent?.orderType || 'MARKET').trim().toUpperCase();
  const entryKind = String(intent?.entry?.kind || '').trim().toUpperCase();
  const explicitPendingPrice = ['LIMIT', 'STOP', 'STOP_LIMIT'].includes(declaredOrderType)
    && entryKind === 'PRICE'
    && Number.isFinite(Number(intent?.entry?.value));

  // Explicit pending orders already carry the exact broker entry price. Their
  // SL/TP and sizing geometry is therefore anchored to that declared price,
  // not to a transient current quote. The platform adapter/broker remains the
  // final authority for whether the pending price is currently placeable.
  // Avoiding this independent quote dependency prevents a valid pending order
  // from disappearing in planning when a connector quote endpoint is briefly
  // unavailable, while preserving all broker preflight and execution gates.
  if (explicitPendingPrice) return false;

  const unprotectedImmediateMarket = declaredOrderType === 'MARKET'
    && intent?.incomplete === true
    && ['MARKET', 'PRICE'].includes(entryKind)
    && intent?.stopLoss == null
    && takeProfits.length === 0;

  // An unprotected immediate entry has no price-dependent protection geometry.
  // This includes both bare "BUY/SELL NOW" signals and an initial exact-price
  // MARKET message that is followed by its full SL/TP signal. For sizing modes
  // that already support quote-independent immediate entry, requiring a quote
  // creates an unnecessary single point of failure before broker dispatch.
  // Protected/range/risk-sized MARKET trades still require broker-authoritative
  // market context.
  return !(unprotectedImmediateMarket && (sizingMode === 'FIXED_LOTS' || sizingMode === 'ADAPTIVE_PERCENT' || sizingMode === 'MARGIN_EQUIVALENT'));
}

export async function orchestrateTradingEventSimulation({
  event = {},
  interpretation = {},
  eventId = null,
  nowMs = Date.now(),
} = {}, {
  stateCoordinator,
  stateStore,
  accountProvider,
  instrumentProvider,
  exposureProvider = async () => ({}),
  marketPriceProvider = async () => undefined,
  refreshPendingOrderLifecycle,
} = {}) {
  if (!stateCoordinator?.correlate) throw new TypeError('stateCoordinator is required');
  if (!stateStore?.putGroup) throw new TypeError('stateStore is required');
  if (typeof accountProvider !== 'function') throw new TypeError('accountProvider is required');
  if (typeof instrumentProvider !== 'function') throw new TypeError('instrumentProvider is required');

  const base = { executionEnabled: false, actions: [] };
  const isSignal = interpretation.status === 'READY' && interpretation.intent;
  const isManagement = interpretation.status === 'MANAGEMENT' && interpretation.management;

  if (!isSignal && !isManagement) {
    return { ...base, status: interpretation.status || 'NO_ACTION', correlation: null, accounts: [] };
  }

  const correlation = await stateCoordinator.correlate(event, interpretation, nowMs);
  if (correlation?.status === 'NEEDS_REVIEW') {
    return { ...base, status: 'NEEDS_REVIEW', correlation, accounts: [] };
  }

  if (isManagement) {
    if (correlation?.status !== 'MATCHED') {
      return { ...base, status: 'CORRELATED', correlation, accounts: [] };
    }
    return orchestrateMatchedManagement({
      event,
      interpretation,
      nowMs,
      correlation,
      stateStore,
      accountProvider,
      refreshPendingOrderLifecycle,
    });
  }

  const isEdit = isSignal && correlation?.status === 'MATCHED' && correlation?.reason === 'EDIT_TARGET';
  if (isEdit) {
    return orchestrateMatchedEdit({
      event,
      interpretation,
      nowMs,
      correlation,
      stateStore,
      accountProvider,
    });
  }

  let isFastCompletion = correlation?.status === 'MATCHED' && correlation?.reason === 'FAST_ENTRY_COMPLETION';
  let isFastSupersession = correlation?.status === 'MATCHED' && correlation?.reason === 'FAST_ENTRY_SUPERSESSION';
  if (correlation?.status !== 'NEW_GROUP' && !isFastCompletion && !isFastSupersession) {
    return { ...base, status: 'CORRELATED', correlation, accounts: [] };
  }

  let matchedByAccount = new Map();
  if (isFastCompletion || isFastSupersession) {
    const loaded = await loadMatchedFastGroups(correlation, stateStore);
    if (!loaded.ok) {
      // The predecessor is optional context. A complete signal remains a
      // valid standalone trade when that context is stale, failed, or gone.
      if (hasStandaloneCompletionIntent(interpretation.intent)) {
        isFastCompletion = false;
        isFastSupersession = false;
      } else {
        return { ...base, status: 'BLOCKED', correlation, accounts: [], reason: loaded.reason };
      }
    } else {
      matchedByAccount = new Map(loaded.groups.map((group) => [String(group.tradeAccountId), group]));
    }
  }

  const accounts = await accountProvider(event.workspace_hint, event, interpretation);
  const results = [];

  for (const rawAccount of Array.isArray(accounts) ? accounts : []) {
    const account = normalizeAccount(rawAccount);
    const matchedGroup = (isFastCompletion || isFastSupersession)
      ? matchedByAccount.get(String(account.id)) || null
      : null;

    if (account.execution_enabled !== true && account.executionEnabled !== true) {
      results.push({ accountId: account.id, status: 'SKIPPED', reason: 'EXECUTION_DISABLED', actions: [] });
      continue;
    }

    const planningIntent = isFastCompletion && matchedGroup
      ? progressiveFastIntent(matchedGroup, interpretation.intent)
      : interpretation.intent;

    let instrument;
    let planningAccount = account;
    let planningInstrument;
    let exposure;
    let currentMarketPrice;
    try {
      instrument = await instrumentProvider(account, planningIntent, event);
      if (!instrument) throw new Error('instrument metadata unavailable');
      planningInstrument = instrument;
      exposure = await exposureProvider(account, planningIntent, event) || {};

      const requiresRiskContext = isRiskSizedAccount(account);
      const requiresMarketPrice = needsPlanningMarketPrice(account, planningIntent);
      if (requiresRiskContext) {
        const marketContext = await marketPriceProvider(account, planningIntent, instrument, event);
        if (marketContext && typeof marketContext === 'object' && !Array.isArray(marketContext)) {
          const brokerAccount = marketContext.brokerAccount ?? marketContext.account ?? {};
          const equity = Number(brokerAccount.equity);
          const balance = Number(brokerAccount.balance);
          const riskBasis = String(account.riskBasis ?? account.risk_basis ?? 'equity').toLowerCase();
          const requiredBasis = String(account.sizingMode ?? account.sizing_mode).toUpperCase() === 'BALANCE_RISK_PERCENT'
            ? balance
            : riskBasis === 'balance' ? balance : equity;
          if (!(Number.isFinite(requiredBasis) && requiredBasis > 0)) {
            throw new Error('broker risk context unavailable: positive follower equity or balance is required');
          }
          planningAccount = {
            ...account,
            ...(Number.isFinite(equity) && equity > 0 ? { equity } : {}),
            ...(Number.isFinite(balance) && balance > 0 ? { balance } : {}),
          };
          planningInstrument = { ...instrument, ...(marketContext.instrument || {}) };
          const suppliedPrice = Number(marketContext.currentMarketPrice ?? marketContext.price);
          if (requiresMarketPrice) {
            if (!(Number.isFinite(suppliedPrice) && suppliedPrice > 0)) {
              throw new Error('broker market price is unavailable for risk-sized planning');
            }
            currentMarketPrice = suppliedPrice;
          }
        } else {
          const riskBasis = String(account.riskBasis ?? account.risk_basis ?? 'equity').toLowerCase();
          const existingBasis = String(account.sizingMode ?? account.sizing_mode).toUpperCase() === 'BALANCE_RISK_PERCENT' || riskBasis === 'balance'
            ? Number(account.balance)
            : Number(account.equity);
          if (!(Number.isFinite(existingBasis) && existingBasis > 0)) {
            throw new Error('broker risk context unavailable for risk-sized planning');
          }
          if (requiresMarketPrice) {
            const suppliedPrice = Number(marketContext);
            if (!(Number.isFinite(suppliedPrice) && suppliedPrice > 0)) {
              throw new Error('broker market price is unavailable for risk-sized planning');
            }
            currentMarketPrice = suppliedPrice;
          }
        }
      } else if (requiresMarketPrice) {
        currentMarketPrice = await marketPriceProvider(account, planningIntent, instrument, event);
      }
    } catch (error) {
      results.push({ accountId: account.id, status: 'BLOCKED', reason: 'MARKET_CONTEXT_UNAVAILABLE', error: error.message, actions: [] });
      continue;
    }

    let plan;
    let completionIntent = planningIntent;
    let logicalTakeProfits = null;
  let completionProtectionSkips = [];
  let passedTakeProfitIndexes = [];
    const groupId = isFastCompletion && matchedGroup
      ? matchedGroup.id
      : `${eventId || event.external_event_id || 'event'}:${account.id}`;
    try {
      if (isFastCompletion && matchedGroup) {
        const prepared = prepareFastCompletionIntent(matchedGroup, planningIntent, currentMarketPrice);
        completionIntent = prepared.intent;
        logicalTakeProfits = prepared.logicalTakeProfits;
        completionProtectionSkips = prepared.protectionSkips ?? [];
        passedTakeProfitIndexes = prepared.passedTakeProfitIndexes || [];
      }
      plan = buildExecutionPlan(completionIntent, {
        account: planningAccount,
        instrument: planningInstrument,
        currentMarketPrice,
        ...(matchedGroup ? {
          protectionReferencePrice: fastCompletionProtectionReference(matchedGroup, currentMarketPrice),
        } : {}),
        groupId,
        exposure,
      });
      plan = applyFollowerLotPolicy(plan, planningAccount);
      if (completionProtectionSkips.length) {
        plan = {
          ...plan,
          protectionSkips: [...(plan.protectionSkips ?? []), ...completionProtectionSkips],
        };
      }
    } catch (error) {
      results.push({ accountId: account.id, status: 'BLOCKED', reason: 'EXECUTION_PLAN_INVALID', error: error.message, actions: [] });
      continue;
    }

    if (plan.status !== 'READY') {
      results.push({
        accountId: account.id,
        status: 'BLOCKED',
        policy: plan.policy,
        risk: plan.risk,
        protectionIssues: plan.protectionIssues ?? [],
        protectionSkips: plan.protectionSkips ?? [],
        actions: [],
      });
      continue;
    }

    if (isFastCompletion && matchedGroup) {
      let reconciliation;
      try {
        reconciliation = reconcilePlannedFastEntry(matchedGroup, {
          ...plan,
          intent: completionIntent,
          logicalTakeProfits,
        }, {
          event,
          eventId,
          account,
          nowMs: Number(nowMs),
          currentMarketPrice,
          passedTakeProfitIndexes,
        });
      } catch (error) {
        results.push({ accountId: account.id, status: 'BLOCKED', reason: 'FAST_ENTRY_RECONCILIATION_FAILED', error: error.message, actions: [] });
        continue;
      }

      await stateStore.putGroup(reconciliation.group);
      results.push({
        accountId: account.id,
        status: 'READY',
        groupId: reconciliation.group.id,
        policy: plan.policy,
        risk: plan.risk,
        protectionIssues: plan.protectionIssues ?? [],
        protectionSkips: plan.protectionSkips ?? [],
        actions: simulationActions(reconciliation.actions),
      });
      continue;
    }

    let closeActions = [];
    if (isFastSupersession && matchedGroup) {
      try {
        closeActions = buildSimulationManagementActions(matchedGroup, { type: 'CLOSE' }).map((action) => ({
          ...action,
          executionGroupId: matchedGroup.id,
          idempotencyKey: `${matchedGroup.id}:supersede:${String(event?.external_event_id ?? eventId ?? nowMs)}:${String(action.legId ?? action.targetIndex ?? 'leg')}`,
        }));
      } catch (error) {
        results.push({ accountId: account.id, status: 'BLOCKED', reason: 'FAST_ENTRY_SUPERSESSION_CLOSE_INVALID', error: error.message, actions: [] });
        continue;
      }
    }

    const group = plannedStateGroup({ ...plan, intent: interpretation.intent }, {
      event,
      eventId,
      account,
      nowMs: Number(nowMs),
    });
    group.incomplete = Boolean(interpretation.intent.incomplete);
    await stateStore.putGroup(group);

    results.push({
      accountId: account.id,
      status: 'READY',
      groupId: group.id,
      policy: plan.policy,
      risk: plan.risk,
      protectionIssues: plan.protectionIssues ?? [],
      protectionSkips: plan.protectionSkips ?? [],
      ...(closeActions.length ? { supersessionCloseActionCount: closeActions.length } : {}),
      actions: simulationActions([...closeActions, ...plan.actions]),
    });
  }

  return {
    ...base,
    status: 'SIMULATED',
    correlation,
    accounts: results,
  };
}
