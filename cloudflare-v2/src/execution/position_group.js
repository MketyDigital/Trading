function decimals(step) {
  const value = Number(step);
  if (!(Number.isFinite(value) && value > 0)) return 0;
  const text = String(value).toLowerCase();
  if (!text.includes('e')) return text.includes('.') ? text.split('.')[1].length : 0;
  const [coefficient, exponentText] = text.split('e');
  const exponent = Number(exponentText);
  const fractionDigits = coefficient.includes('.') ? coefficient.split('.')[1].length : 0;
  return Math.max(0, fractionDigits - exponent);
}

function floorToStep(value, step) {
  const ratio = Number(value) / Number(step);
  const tolerance = Number.EPSILON * Math.max(1, Math.abs(ratio)) * 8;
  return Number((Math.floor(ratio + tolerance) * Number(step)).toFixed(decimals(step)));
}

function finiteProtection(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function currentStopLoss(group, leg) {
  return finiteProtection(leg?.stopLoss ?? group?.stopLoss);
}

function currentTakeProfit(leg) {
  return finiteProtection(leg?.takeProfit);
}

function logicalTargetIndex(leg) {
  const value = Number(leg?.logicalTargetIndex ?? leg?.targetIndex);
  return Number.isFinite(value) ? value : undefined;
}

function preservedStopLoss(group, leg) {
  const value = currentStopLoss(group, leg);
  return value == null ? {} : { stopLoss: value };
}

function preservedTakeProfit(leg) {
  const value = currentTakeProfit(leg);
  return value == null ? {} : { takeProfit: value };
}

function sameProtectionPrice(left, right) {
  const a = finiteProtection(left);
  const b = finiteProtection(right);
  if (a == null || b == null) return a === b;
  return Math.abs(a - b) <= Math.max(1e-9, Math.abs(a) * 1e-10, Math.abs(b) * 1e-10);
}

const COMPOUND_PROTECTION_TYPES = new Set([
  'MOVE_SL_TO_BE',
  'MOVE_SL',
  'CHANGE_TP',
  'REMOVE_SL',
  'REMOVE_TP',
]);

function coalesceCompoundProtectionActions(group, children) {
  if (!children.every((child) => child && COMPOUND_PROTECTION_TYPES.has(child.type))) return null;

  const openLegs = group.legs.filter((leg) => leg.status === 'OPEN' && leg.brokerPositionId);
  const states = openLegs.map((leg) => ({
    leg,
    stopLoss: currentStopLoss(group, leg),
    takeProfit: currentTakeProfit(leg),
    clearStopLoss: false,
    clearTakeProfit: false,
    touched: false,
  }));

  for (const child of children) {
    if (child.type === 'MOVE_SL_TO_BE') {
      if (!Number.isFinite(Number(group.entryPrice))) throw new Error('entryPrice is required for break-even');
      for (const state of states) {
        state.stopLoss = Number(group.entryPrice);
        state.clearStopLoss = false;
        state.touched = true;
      }
      continue;
    }

    if (child.type === 'MOVE_SL') {
      const stopLoss = Number(child.stopLoss);
      if (!Number.isFinite(stopLoss)) throw new Error('finite stopLoss is required');
      for (const state of states) {
        state.stopLoss = stopLoss;
        state.clearStopLoss = false;
        state.touched = true;
      }
      continue;
    }

    if (child.type === 'REMOVE_SL') {
      for (const state of states) {
        state.stopLoss = null;
        state.clearStopLoss = true;
        state.touched = true;
      }
      continue;
    }

    const targetIndex = child.targetIndex == null ? null : Number(child.targetIndex);
    const matchingStates = targetIndex == null
      ? states
      : states.filter(({ leg }) => logicalTargetIndex(leg) === targetIndex);

    if (child.type === 'CHANGE_TP') {
      const takeProfit = Number(child.takeProfit);
      if (!Number.isFinite(takeProfit)) throw new Error('finite takeProfit is required');
      for (const state of matchingStates) {
        state.takeProfit = takeProfit;
        state.clearTakeProfit = false;
        state.touched = true;
      }
      continue;
    }

    if (child.type === 'REMOVE_TP') {
      for (const state of matchingStates) {
        state.takeProfit = null;
        state.clearTakeProfit = true;
        state.touched = true;
      }
    }
  }

  return states
    .filter((state) => state.touched)
    .map(({ leg, stopLoss, takeProfit, clearStopLoss, clearTakeProfit }) => ({
      type: 'MODIFY_POSITION',
      legId: leg.legId,
      targetIndex: logicalTargetIndex(leg),
      brokerPositionId: leg.brokerPositionId,
      symbol: group.symbol,
      ...(stopLoss != null ? { stopLoss } : clearStopLoss ? { clearStopLoss: true } : {}),
      ...(takeProfit != null ? { takeProfit } : clearTakeProfit ? { clearTakeProfit: true } : {}),
    }));
}

export function allocateVolumeAcrossTargets(totalLots, targetCount, volumeStep = 0.01) {
  if (!Number.isInteger(targetCount) || targetCount < 1) throw new TypeError('targetCount must be >= 1');
  if (!Number.isFinite(Number(totalLots)) || !(Number(totalLots) > 0)
    || !Number.isFinite(Number(volumeStep)) || !(Number(volumeStep) > 0)) {
    throw new TypeError('finite positive totalLots and volumeStep required');
  }
  // Never allocate more volume than the broker-normalized total. Floating-point
  // ratios can sit just above an integer; floor with a small tolerance only for
  // representation noise, not for a genuine partial step.
  const ratio = Number(totalLots) / Number(volumeStep);
  const stepIndexTolerance = Number.EPSILON * Math.max(1, Math.abs(ratio)) * 8;
  const totalSteps = Math.floor(ratio + stepIndexTolerance);
  if (totalSteps < targetCount) throw new RangeError('totalLots is too small for target count at configured volumeStep');
  const baseSteps = Math.floor(totalSteps / targetCount);
  let remainder = totalSteps - baseSteps * targetCount;
  const result = [];
  for (let i = 0; i < targetCount; i += 1) {
    const steps = baseSteps + (remainder > 0 ? 1 : 0);
    if (remainder > 0) remainder -= 1;
    result.push(Number((steps * volumeStep).toFixed(decimals(volumeStep))));
  }
  return result;
}

export function buildPositionGroup(intent, { totalLots, volumeStep = 0.01, groupId = null } = {}) {
  const targets = Array.isArray(intent.takeProfits) && intent.takeProfits.length ? intent.takeProfits : [null];
  const volumes = allocateVolumeAcrossTargets(totalLots, targets.length, volumeStep);
  const declaredIndexes = Array.isArray(intent.takeProfitTargetIndexes) ? intent.takeProfitTargetIndexes : [];
  const entryPrice = intent.entry?.kind === 'PRICE' ? intent.entry.value : null;
  return {
    id: groupId,
    symbol: intent.symbol?.canonical,
    side: intent.side,
    orderType: intent.orderType,
    entryPrice,
    entry: intent.entry,
    stopLoss: intent.stopLoss ?? null,
    status: 'PLANNED',
    legs: targets.map((takeProfit, index) => {
      const targetIndex = Number(declaredIndexes[index]) || index + 1;
      return {
        legId: `leg-${targetIndex}`,
        targetIndex,
        ...(targetIndex !== index + 1 ? { logicalTargetIndex: targetIndex } : {}),
        lots: volumes[index],
        stopLoss: intent.stopLoss ?? null,
        takeProfit,
        status: 'PLANNED',
        ...(intent.preserveTakeProfitSlots === true && takeProfit == null ? { takeProfitPlaceholder: true } : {}),
        ...(['LIMIT', 'STOP', 'STOP_LIMIT'].includes(String(intent.orderType || '').toUpperCase())
          ? { lifecycleTrackingEnabled: true }
          : {}),
      };
    }),
  };
}

export function reconcileFastEntry(existingGroup, completedIntent, { totalLots, volumeStep = 0.01 } = {}) {
  if (!existingGroup?.legs?.length) throw new TypeError('existing fast-entry group required');
  const desired = buildPositionGroup(completedIntent, { totalLots, volumeStep, groupId: existingGroup.id });
  const firstOpen = existingGroup.legs.find((leg) => leg.status === 'OPEN' && leg.brokerPositionId);
  if (!firstOpen) throw new Error('no open broker position available for fast-entry promotion');

  const actions = [{
    type: 'MODIFY_POSITION',
    legId: firstOpen.legId,
    brokerPositionId: firstOpen.brokerPositionId,
    symbol: completedIntent.symbol?.canonical,
    stopLoss: completedIntent.stopLoss ?? null,
    takeProfit: desired.legs[0]?.takeProfit ?? null,
    targetIndex: logicalTargetIndex(firstOpen) ?? 1,
  }];

  for (let i = 1; i < desired.legs.length; i += 1) {
    actions.push({
      type: 'OPEN_POSITION',
      legId: desired.legs[i].legId,
      targetIndex: i + 1,
      side: completedIntent.side,
      orderType: completedIntent.orderType,
      symbol: completedIntent.symbol?.canonical,
      entry: completedIntent.entry,
      lots: desired.legs[i].lots,
      stopLoss: completedIntent.stopLoss ?? null,
      takeProfit: desired.legs[i].takeProfit ?? null,
    });
  }

  return { group: desired, actions };
}

export function buildTargetProtectionActions(group, targetIndex) {
  if (!group?.legs) return [];
  const index = Number(targetIndex);
  if (!Number.isInteger(index) || index < 1) throw new Error('valid targetIndex is required');

  const takeProfitAt = (target) => {
    const leg = group.legs.find((candidate) => logicalTargetIndex(candidate) === target);
    return finiteProtection(leg?.takeProfit)
      ?? finiteProtection(group?.riskPlan?.logicalTakeProfits?.[target - 1]);
  };
  const hitLeg = group.legs.find((leg) => logicalTargetIndex(leg) === index);
  const hitTakeProfit = takeProfitAt(index);
  if (!hitLeg || hitTakeProfit == null) throw new Error('target-hit takeProfit is unavailable');
  const hasSkippedLogicalTargets = Array.isArray(group?.riskPlan?.logicalTakeProfits);

  let protectedStop;
  if (index === 1) {
    if (finiteProtection(group.entryPrice) == null) throw new Error('entryPrice is required for TP1 protection');
    protectedStop = Number(group.entryPrice);
  } else {
    // Some target levels can be deliberately skipped (already passed or
    // invalid at entry). Use the closest earlier valid TP, or protect at
    // break-even when there was no valid earlier target.
    let previousTakeProfit = null;
    for (let previousIndex = index - 1; previousIndex >= 1; previousIndex -= 1) {
      previousTakeProfit = takeProfitAt(previousIndex);
      if (previousTakeProfit != null) break;
    }
    protectedStop = previousTakeProfit ?? finiteProtection(group.entryPrice);
    if (protectedStop == null) throw new Error('entryPrice is required for target protection');
  }

  return group.legs
    .filter((leg) => leg.status === 'OPEN' && leg.brokerPositionId
      && (logicalTargetIndex(leg) > index
        || (hasSkippedLogicalTargets
          && logicalTargetIndex(leg) < index
          && finiteProtection(leg.takeProfit) == null
          && finiteProtection(group.riskPlan.logicalTakeProfits[logicalTargetIndex(leg) - 1]) != null)))
    .filter((leg) => !sameProtectionPrice(currentStopLoss(group, leg), protectedStop))
    .map((leg) => ({
      type: 'MODIFY_POSITION',
      legId: leg.legId,
      brokerPositionId: leg.brokerPositionId,
      symbol: group.symbol,
      stopLoss: protectedStop,
      ...preservedTakeProfit(leg),
      targetIndex: logicalTargetIndex(leg),
    }));
}

export function buildManagementActions(group, management) {
  if (!group?.legs) return [];

  if (management?.type === 'COMPOUND') {
    const children = Array.isArray(management.actions) ? management.actions : [];
    if (children.length < 2) throw new Error('compound management requires at least two actions');
    if (children.some((child) => !child || child.type === 'COMPOUND')) {
      throw new Error('nested compound management is not supported');
    }

    const coalescedProtection = coalesceCompoundProtectionActions(group, children);
    if (coalescedProtection) {
      if (coalescedProtection.length === 0) throw new Error('compound management action unavailable');
      return coalescedProtection;
    }

    const expanded = children.map((child) => {
      const actions = buildManagementActions(group, child);
      if (!Array.isArray(actions) || actions.length === 0) {
        throw new Error(`compound management action unavailable: ${String(child?.type || 'UNKNOWN')}`);
      }
      return actions;
    });
    return expanded.flat();
  }

  const positionId = String(management?.brokerPositionId ?? management?.broker_position_id ?? management?.positionId ?? management?.position_id ?? '').trim();
  const orderId = String(management?.brokerOrderId ?? management?.broker_order_id ?? management?.orderId ?? management?.order_id ?? '').trim();
  const accountId = String(management?.tradeAccountId ?? management?.trade_account_id ?? management?.accountId ?? management?.account_id ?? '').trim();
  if (accountId && String(group.tradeAccountId ?? '') !== accountId) return [];
  // Explicit close/cancel identities are not group-wide instructions. TP
  // protection intentionally continues to operate on the logical target cohort.
  const scopedClose = ['CLOSE', 'CLOSE_ALL', 'CLOSE_PARTIAL', 'CANCEL_PENDING'].includes(management?.type)
    && Boolean(positionId || orderId);
  const scopedLegs = scopedClose ? group.legs.filter(leg =>
    (!positionId || String(leg.brokerPositionId ?? '') === positionId)
    && (!orderId || String(leg.brokerOrderId ?? '') === orderId)) : group.legs;
  if (scopedClose && scopedLegs.length !== 1) return [];
  const openLegs = scopedLegs.filter((leg) => leg.status === 'OPEN' && leg.brokerPositionId);
  if (management?.type === 'TARGET_HIT') {
    return buildTargetProtectionActions(group, management.targetIndex);
  }
  if (management?.type === 'MOVE_SL_TO_BE') {
    if (!Number.isFinite(Number(group.entryPrice))) throw new Error('entryPrice is required for break-even');
    return openLegs
      .filter((leg) => !sameProtectionPrice(currentStopLoss(group, leg), Number(group.entryPrice)))
      .map((leg) => ({
        type: 'MODIFY_POSITION',
        managementType: 'MOVE_SL_TO_BE',
        legId: leg.legId,
        targetIndex: logicalTargetIndex(leg),
        brokerPositionId: leg.brokerPositionId,
        symbol: group.symbol,
        side: group.side,
        entryPrice: Number(group.entryPrice),
        stopLoss: Number(group.entryPrice),
        ...preservedTakeProfit(leg),
      }));
  }
  if (management?.type === 'MOVE_SL') {
    const stopLoss = Number(management.stopLoss);
    if (!Number.isFinite(stopLoss)) throw new Error('finite stopLoss is required');
    const targetIndex = management.targetIndex == null ? null : Number(management.targetIndex);
    const matchingLegs = targetIndex == null ? openLegs : openLegs.filter((leg) => logicalTargetIndex(leg) === targetIndex);
    return matchingLegs.map((leg) => ({
      type: 'MODIFY_POSITION',
      legId: leg.legId,
      targetIndex: logicalTargetIndex(leg),
      brokerPositionId: leg.brokerPositionId,
      symbol: group.symbol,
      stopLoss,
      ...preservedTakeProfit(leg),
    }));
  }
  if (management?.type === 'CHANGE_TP') {
    const takeProfit = Number(management.takeProfit);
    if (!Number.isFinite(takeProfit)) throw new Error('finite takeProfit is required');
    const targetIndex = management.targetIndex == null ? null : Number(management.targetIndex);
    const matchingLegs = targetIndex == null
      ? openLegs
      : openLegs.filter((leg) => logicalTargetIndex(leg) === targetIndex);
    return matchingLegs.map((leg) => ({
      type: 'MODIFY_POSITION',
      legId: leg.legId,
      targetIndex: logicalTargetIndex(leg),
      brokerPositionId: leg.brokerPositionId,
      symbol: group.symbol,
      takeProfit,
      ...preservedStopLoss(group, leg),
    }));
  }
  if (management?.type === 'REMOVE_SL') {
    const targetIndex = management.targetIndex == null ? null : Number(management.targetIndex);
    const matchingLegs = targetIndex == null ? openLegs : openLegs.filter((leg) => logicalTargetIndex(leg) === targetIndex);
    return matchingLegs.map((leg) => ({
      type: 'MODIFY_POSITION',
      managementType: 'REMOVE_SL',
      legId: leg.legId,
      targetIndex: logicalTargetIndex(leg),
      brokerPositionId: leg.brokerPositionId,
      symbol: group.symbol,
      clearStopLoss: true,
      ...preservedTakeProfit(leg),
    }));
  }
  if (management?.type === 'REMOVE_TP') {
    const targetIndex = management.targetIndex == null ? null : Number(management.targetIndex);
    const matchingLegs = targetIndex == null
      ? openLegs
      : openLegs.filter((leg) => logicalTargetIndex(leg) === targetIndex);
    return matchingLegs.map((leg) => ({
      type: 'MODIFY_POSITION',
      managementType: 'REMOVE_TP',
      legId: leg.legId,
      targetIndex: logicalTargetIndex(leg),
      brokerPositionId: leg.brokerPositionId,
      symbol: group.symbol,
      clearTakeProfit: true,
      ...preservedStopLoss(group, leg),
    }));
  }
  if (management?.type === 'CLOSE_PARTIAL') {
    const requestedLots = management.lots == null ? null : Number(management.lots);
    const fraction = management.fraction == null ? null : Number(management.fraction);
    const hasLots = Number.isFinite(requestedLots) && requestedLots > 0;
    const hasFraction = Number.isFinite(fraction) && fraction > 0 && fraction <= 1;
    if (!hasLots && !hasFraction) throw new Error('partial close requires positive lots or fraction > 0 and <= 1');

    return openLegs.map((leg) => {
      const volumeStep = Number(management.volumeStep || leg.volumeStepLots || 0.01);
      if (!(volumeStep > 0)) throw new Error('partial-close volumeStep must be positive');
      const legLots = Number(leg.lots);
      let lots;
      if (hasLots) {
        lots = floorToStep(requestedLots, volumeStep);
        if (!(lots > 0)) throw new Error('partial-close lots are below the representable volume step');
        if (Number.isFinite(legLots) && lots >= legLots) {
          throw new Error('partial-close volume is not representable without full close');
        }
      } else if (Number.isFinite(legLots)) {
        lots = floorToStep(legLots * fraction, volumeStep);
        if (!(lots > 0) || lots >= legLots) {
          throw new Error('partial-close volume is not representable without full close');
        }
      }
      return {
        type: 'CLOSE_PARTIAL',
        legId: leg.legId,
        targetIndex: logicalTargetIndex(leg),
        brokerPositionId: leg.brokerPositionId,
        symbol: group.symbol,
        ...(hasFraction ? { fraction } : {}),
        lots,
      };
    });
  }
  if (management?.type === 'CANCEL_PENDING') {
    return scopedLegs
      .filter((leg) => String(leg?.status || '').toUpperCase() === 'PENDING' && leg.brokerOrderId)
      .map((leg) => ({
        type: 'CANCEL_PENDING',
        legId: leg.legId,
        targetIndex: logicalTargetIndex(leg),
        brokerOrderId: leg.brokerOrderId,
        symbol: group.symbol,
      }));
  }
  if (management?.type === 'CLOSE' || management?.type === 'CLOSE_ALL') {
    const potentiallyPending = (leg) => {
      if (!leg.brokerOrderId) return false;
      if (leg.status === 'PENDING') return true;
      const pendingOrderType = ['LIMIT', 'STOP', 'STOP_LIMIT'].includes(String(group.orderType || '').toUpperCase());
      return pendingOrderType
        && !leg.brokerDealId
        && !(Number.isFinite(Number(leg.fillPrice)) && Number(leg.fillPrice) > 0);
    };
    const pendingLegs = scopedLegs.filter(potentiallyPending);
    const closeActions = openLegs
      .filter((leg) => !potentiallyPending(leg))
      .map((leg) => ({
        type: 'CLOSE_POSITION',
        legId: leg.legId,
        targetIndex: logicalTargetIndex(leg),
        brokerPositionId: leg.brokerPositionId,
        ...(leg.brokerOrderId != null ? { brokerOrderId: leg.brokerOrderId } : {}),
        symbol: group.symbol,
        lots: leg.lots,
      }));
    const cancelActions = pendingLegs.map((leg) => ({
      type: 'CANCEL_PENDING',
      legId: leg.legId,
      targetIndex: logicalTargetIndex(leg),
      brokerOrderId: leg.brokerOrderId,
      symbol: group.symbol,
    }));
    return [...closeActions, ...cancelActions];
  }
  return [];
}
