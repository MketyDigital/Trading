function text(value) {
  return String(value ?? '').trim();
}

function safeObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function destinationType(destination = {}) {
  return text(destination.destination_type ?? destination.destinationType ?? destination.type).toLowerCase();
}

function canonicalSymbol(interpretation = {}) {
  const intent = interpretation?.intent && typeof interpretation.intent === 'object' ? interpretation.intent : {};
  const symbol = intent?.symbol && typeof intent.symbol === 'object' ? intent.symbol : {};
  return text(
    symbol.canonical
    ?? symbol.canonicalSymbol
    ?? symbol.canonical_symbol
    ?? intent.canonicalSymbol
    ?? intent.canonical_symbol
    ?? intent.symbolCanonical
    ?? intent.symbol_canonical
    ?? interpretation.canonicalSymbol
    ?? interpretation.canonical_symbol,
  ).toUpperCase();
}

function normalizedList(value) {
  if (value === undefined || value === null) return { ok: true, values: [] };
  if (!Array.isArray(value)) return { ok: false, values: [] };
  const values = [...new Set(value.map((item) => text(item).toUpperCase()).filter(Boolean))];
  return { ok: true, values };
}

export const UPDATE_EVENT_TYPES = new Set(['TP_HIT', 'SL_HIT', 'ANALYSIS', 'DAILY_ROUNDUP', 'WEEKLY_ROUNDUP', 'MONTHLY_ROUNDUP']);

function normalizedKind(value) {
  return text(value).toUpperCase().replace(/[\s-]+/g, '_');
}

/**
 * Resolve only well-sourced broker lifecycle confirmations or unmistakable
 * weekly roundup posts. Unknown commentary is not treated as a notification.
 */
export function hasNewTradeInstruction(value) {
  const raw = text(value);
  return raw.split(/\r?\n/).some(line => {
    const s = line.replace(/^[^\p{L}\p{N}]+/u, '').trim();
    return /^(?:new\s+)?(?:buy|sell|long|short)\b(?!\s+(?:was|has|had|closed|hit|position\s+(?:closed|hit))\b)/i.test(s)
      || /^(?:[A-Z]{3,10}(?:\s*\(1s\))?|V\d{2,3}(?:\s*\(1s\))?|Volatility\s+\d+(?:\s*\(1s\))?)\s+(?:buy|sell|long|short)\b/i.test(s)
      || /^(?:entry|entry\s+(?:price|zone|range)|buy\s+limit|sell\s+limit|buy\s+stop|sell\s+stop)\s*[:\-–]?\s*\d/i.test(s)
      || /\b(?:buy|sell)\s+(?:now|at market|limit|stop)\b/i.test(s);
  });
}

export function classifyUpdateEvent(interpretation = {}, event = {}) {
  interpretation = safeObject(interpretation);
  event = safeObject(event);
  const management = safeObject(interpretation.management);
  const metadata = safeObject(event.metadata);
  const payload = safeObject(event.structured_payload ?? event.structuredPayload);
  const brokerFill = safeObject(metadata.broker_fill ?? metadata.brokerFill);
  const brokerActivity = safeObject(metadata.broker_activity ?? metadata.brokerActivity);

  const managementType = normalizedKind(management.type ?? management.action);
  const brokerFillKind = normalizedKind(brokerFill.kind);
  const brokerActivityKind = normalizedKind(brokerActivity.kind ?? payload.activityKind ?? payload.activity_kind);
  const payloadKind = normalizedKind(payload.kind);
  const status = normalizedKind(interpretation.status ?? event.processing_status ?? event.processingStatus);
  const hasTradeIntent = Boolean(interpretation.intent && typeof interpretation.intent === 'object');

  // A route configured to receive notifications must never accept an event
  // that carries a trade intent, needs review, or is in a trade-action state,
  // even when accompanying metadata/text mentions a TP/SL hit.
  if (hasTradeIntent) return null;
  if (hasNewTradeInstruction(event.text ?? event.raw_text ?? event.rawText)) return null;
  const tradeActionStatuses = new Set([
    'READY', 'FAST_ENTRY', 'SIGNAL_COMPLETION', 'ENTRY_UPDATE', 'SL_UPDATE',
    'TP_UPDATE', 'ADD_POSITION', 'REDUCE_POSITION', 'MOVE_SL_TO_BE', 'MOVE_SL',
    'TRAIL_STOP', 'CLOSE', 'CLOSE_PARTIAL', 'CLOSE_ALL', 'CANCEL', 'CANCEL_PENDING',
    'PENDING_ORDER', 'PENDING_ORDER_UPDATE',
  ]);
  if (tradeActionStatuses.has(status)) return null;

  if (status !== 'NEEDS_REVIEW' && (['TP_HIT', 'TAKE_PROFIT_HIT', 'TARGET_HIT'].includes(managementType)
    || (status === 'MANAGEMENT' && ['TAKE_PROFIT', 'TP'].includes(brokerFillKind))
    || ['TAKE_PROFIT', 'TP', 'PARTIAL_TAKE_PROFIT', 'PARTIAL_TP'].includes(brokerActivityKind)
    || (status === 'MANAGEMENT' && payloadKind === 'BROKER_TP_FILL'))) return 'TP_HIT';

  if (status !== 'NEEDS_REVIEW' && (['SL_HIT', 'STOP_LOSS_HIT'].includes(managementType)
    || ['STOP_LOSS', 'SL', 'PARTIAL_STOP_LOSS', 'PARTIAL_SL'].includes(brokerActivityKind)
    || ['STOP_LOSS_HIT', 'SL_HIT'].includes(payloadKind))) return 'SL_HIT';

  // MANAGEMENT is the only canonical status that can qualify as a TP/SL
  // notification, and only via the explicit lifecycle fields checked above.
  if (status === 'MANAGEMENT' && !['CLOSE','CLOSE_ALL','CLOSE_PARTIAL','TARGET_HIT','TP_HIT','SL_HIT'].includes(managementType)) return null;

  const rawText = text(event.text ?? event.raw_text ?? event.rawText);
  // Block even misinterpreted entries and mixed promotional trade calls.
  if (hasNewTradeInstruction(rawText)) return null;
  const lines = rawText.split(/\r?\n/).map(s => s.trim());
  if (lines.some(s => /^\s*(?:[✅🎯🔥💰✔️🏆]+\s*)?(?:TP\s*\d*|take\s*profit\s*\d*|target\s*\d*)\s*(?:[:\-–]?\s*\d+(?:\.\d+)?\s*)?(?:hit|reached|achieved|secured|done|✅|✔️)/iu.test(s))) return 'TP_HIT';
  if (lines.some(s => /^\s*(?:[❌🛑🔴]+\s*)?(?:SL|stop\s*loss)\s*(?:[:\-–]?\s*\d+(?:\.\d+)?\s*)?(?:hit|triggered|reached|❌|🛑)/iu.test(s))) return 'SL_HIT';
  if (status === 'MANAGEMENT') return null;
  // A provider outage often leaves genuine non-trade content in NEEDS_REVIEW.
  // Require clear substantive evidence before allowing a text-only recap/analysis.
  if (status === 'NEEDS_REVIEW' && !/\b(?:pips?|points?|wins?|losses?|profits?|support|resistance|trend|bullish|bearish|momentum|breakout|liquidity|volatility|closed)\b/i.test(rawText)) return null;
  for (const line of lines) {
    const heading = line.replace(/^[^\p{L}\p{N}]+/u, '').trim();
    const roundup = heading.match(/^(daily|weekly|monthly|end of (?:the )?(?:day|week|month))\s+(?:trading\s+|performance\s+)?(?:round[ -]?up|recap|summary|results|review)\b/i);
    if (roundup) {
      const period = roundup[1].toLowerCase();
      return period.includes('month') ? 'MONTHLY_ROUNDUP' : period.includes('week') ? 'WEEKLY_ROUNDUP' : 'DAILY_ROUNDUP';
    }
    if (/^(?:(?:market|technical|fundamental|chart|price action|daily|weekly)\s+)?analysis\b/i.test(heading) && rawText.length > heading.split(':')[0].length + 3) return 'ANALYSIS';
  }
  return null;
}

// Recover the distinctive broken portal-save shape only when the owner's
// template name explicitly says updates only. Never infer from brand/header.
export function legacyUpdatesOnlyTemplate(template = {}) {
  template = safeObject(template);
  const layout = safeObject(template.layout);
  if (Object.hasOwn(layout,'deliveryPolicy') || Object.hasOwn(layout,'delivery_policy')) return false;
  return /\b(?:updates?[\s_-]+only|only[\s_-]+updates?)\b/i.test(text(template.template_name ?? template.templateName))
    && text(template.formatting_mode ?? template.formattingMode).toLowerCase() === 'clean'
    && text(template.parse_mode ?? template.parseMode).toUpperCase() === 'HTML'
    && Object.hasOwn(layout,'aiInstructions');
}

export function updateTemplatePolicy(template = {}) {
  template = safeObject(template);
  const layout = safeObject(template.layout);
  if (legacyUpdatesOnlyTemplate(template)) return { mode:'updates_only', allowedEvents:[...UPDATE_EVENT_TYPES], prependHeader:true };
  return layout.deliveryPolicy ?? layout.delivery_policy;
}

export function isUpdatesOnlyTemplate(template = {}) {
  const policy = safeObject(updateTemplatePolicy(template));
  return normalizedKind(policy.mode ?? policy.type) === 'UPDATES_ONLY';
}

function updateOnlyDecision(destination, interpretation, event) {
  const template = safeObject(destination?.template);
  if (destinationType(destination) === 'telegram' && text(destination.template_id ?? destination.templateId) && !destination?.template) return { allowed: false, reason: 'ROUTE_ASSIGNED_TEMPLATE_UNAVAILABLE' };
  const layout = safeObject(template.layout);
  const hasPolicy = Object.prototype.hasOwnProperty.call(layout, 'deliveryPolicy')
    || Object.prototype.hasOwnProperty.call(layout, 'delivery_policy')
    || (destinationType(destination) === 'telegram' && legacyUpdatesOnlyTemplate(template));
  if (!hasPolicy) return null;
  const rawPolicy = updateTemplatePolicy(template);
  if (!rawPolicy || typeof rawPolicy !== 'object' || Array.isArray(rawPolicy)) {
    return { allowed: false, reason: 'ROUTE_UPDATE_TEMPLATE_INVALID' };
  }
  const policy = safeObject(rawPolicy);
  const mode = normalizedKind(policy.mode ?? policy.type);
  if (mode !== 'UPDATES_ONLY') return { allowed: false, reason: 'ROUTE_UPDATE_TEMPLATE_INVALID' };

  if (destinationType(destination) !== 'telegram') {
    return { allowed: false, reason: 'ROUTE_UPDATE_TEMPLATE_TELEGRAM_ONLY' };
  }

  const allowed = normalizedList(policy.allowedEvents ?? policy.allowed_events);
  if (!allowed.ok || allowed.values.length === 0
    || allowed.values.some((item) => !UPDATE_EVENT_TYPES.has(item))) {
    return { allowed: false, reason: 'ROUTE_UPDATE_TEMPLATE_INVALID' };
  }

  const eventType = classifyUpdateEvent(interpretation, event);
  if (!eventType || !allowed.values.includes(eventType)) {
    return { allowed: false, reason: 'ROUTE_UPDATE_EVENT_NOT_ALLOWED' };
  }
  return null;
}

export function evaluateRouteFilters(filters, interpretation, destination = {}, event = {}) {
  const updateOnly = updateOnlyDecision(destination, interpretation, event);
  if (updateOnly) return updateOnly;

  if (filters === undefined || filters === null) return { allowed: true, reason: null };
  if (typeof filters !== 'object' || Array.isArray(filters)) {
    return destinationType(destination) === 'broker_account'
      ? { allowed: false, reason: 'ROUTE_FILTERS_INVALID' }
      : { allowed: true, reason: null };
  }

  const allowed = normalizedList(filters.allowedCanonicalSymbols ?? filters.allowed_canonical_symbols);
  const blocked = normalizedList(filters.blockedCanonicalSymbols ?? filters.blocked_canonical_symbols);
  if (!allowed.ok || !blocked.ok) {
    return destinationType(destination) === 'broker_account'
      ? { allowed: false, reason: 'ROUTE_FILTERS_INVALID' }
      : { allowed: true, reason: null };
  }

  if (!allowed.values.length && !blocked.values.length) return { allowed: true, reason: null };

  const symbol = canonicalSymbol(interpretation);
  if (!symbol) {
    return destinationType(destination) === 'broker_account'
      ? { allowed: false, reason: 'ROUTE_FILTER_SYMBOL_UNAVAILABLE' }
      : { allowed: true, reason: null };
  }

  if (blocked.values.includes(symbol)) return { allowed: false, reason: 'ROUTE_FILTER_SYMBOL_BLOCKED' };
  if (allowed.values.length && !allowed.values.includes(symbol)) {
    return { allowed: false, reason: 'ROUTE_FILTER_SYMBOL_NOT_ALLOWED' };
  }
  return { allowed: true, reason: null };
}
