import { buildMT5OrderCommand, buildMT5ManagementCommand } from '../execution/platform_translation.js';
import { resolveAccountSymbol } from '../execution/account_symbol_catalog.js';
import { buildMt5ConnectorEnvelope } from './mt5_connector_protocol.js';

function classifiedError(message, { code, failureClass, cause, result } = {}) {
  const error = new Error(String(message || code || 'MT5 connector execution failed'), cause ? { cause } : undefined);
  if (code) error.code = code;
  if (failureClass) error.failureClass = failureClass;
  if (result && typeof result === 'object') error.result = result;
  return error;
}
function classifyMt5RejectedReason(reason = '', body = {}) {
  const textReason = String(reason || '').trim();
  const upper = textReason.toUpperCase();
  const retcode = Number(textReason.match(/\bretcode\s*=\s*(\d+)/i)?.[1]);

  // Terminal broker/account constraints. These should never be retried
  // automatically because a later balance/configuration change could turn an
  // old signal into an unexpected new position.
  if (retcode === 10019 || /\bNO MONEY\b|NOT ENOUGH (?:MONEY|FUNDS|MARGIN)/i.test(textReason)) {
    return { code: 'NOT_ENOUGH_MONEY', failureClass: 'TERMINAL' };
  }
  if (retcode === 10014 || /INVALID VOLUME/i.test(textReason)) {
    return { code: 'INVALID_VOLUME', failureClass: 'TERMINAL' };
  }
  if (retcode === 10016 || /INVALID STOPS?/i.test(textReason)) {
    return { code: 'INVALID_STOPS', failureClass: 'TERMINAL' };
  }
  if (retcode === 10018 || /MARKET CLOSED/i.test(textReason)) {
    return { code: 'MARKET_CLOSED', failureClass: 'TERMINAL' };
  }
  if (retcode === 10015 || /INVALID PRICE/i.test(textReason)) {
    return { code: 'INVALID_PRICE', failureClass: 'TERMINAL' };
  }

  // Short-lived market/transport conditions. These remain bounded by the
  // destination retry runtime's age and live-price validity checks.
  if (retcode === 10004 || /\bREQUOTE\b/i.test(textReason)) {
    return { code: 'MT5_REQUOTE', failureClass: 'RETRYABLE' };
  }
  if (retcode === 10020 || /PRICE CHANGED/i.test(textReason)) {
    return { code: 'MT5_PRICE_CHANGED', failureClass: 'RETRYABLE' };
  }
  if (retcode === 10021 || /PRICE OFF|NO QUOTES?/i.test(textReason)) {
    return { code: 'MT5_PRICE_OFF', failureClass: 'RETRYABLE' };
  }
  if (retcode === 10024 || /TOO (?:MANY|FREQUENT) REQUESTS?/i.test(textReason)) {
    return { code: 'MT5_TOO_FREQUENT_REQUESTS', failureClass: 'RETRYABLE' };
  }
  if (retcode === 10031 || /CONNECTION/i.test(textReason)) {
    return { code: 'MT5_CONNECTION', failureClass: 'RETRYABLE' };
  }

  return { code: 'MT5_CONNECTOR_REJECTED', failureClass: 'TERMINAL', result: body };
}

function normalizeGatewayUrl(value) {
  const raw = String(value ?? '').trim().replace(/\/+$/, '');
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new TypeError('MT5 connector gateway URL must be clean https');
  return url.toString().replace(/\/$/, '');
}
async function identity({ baseUrl, accountRowId, controlSecret, fetchFn }) {
  let response;
  try {
    response = await fetchFn(`${baseUrl}/v1/mt5-connections/${encodeURIComponent(accountRowId)}`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${controlSecret}` }, signal: AbortSignal.timeout(5000),
    });
  } catch (cause) {
    throw classifiedError('MT5 connector identity unavailable', { code: 'MT5_CONNECTOR_OFFLINE', failureClass: 'RETRYABLE', cause });
  }
  let body = {}; try { body = await response.json(); } catch {}
  if (!response.ok || body?.online !== true) throw classifiedError('MT5 connector offline', { code: 'MT5_CONNECTOR_OFFLINE', failureClass: 'RETRYABLE', result: body });
  if (String(body.accountRowId ?? '') !== String(accountRowId)) throw classifiedError('MT5 connector account mismatch', { code: 'MT5_CONNECTOR_ACCOUNT_MISMATCH', failureClass: 'TERMINAL', result: body });
  const accountNumber = String(body?.identity?.accountNumber ?? '').trim();
  if (!accountNumber) throw classifiedError('MT5 connector broker identity missing', { code: 'MT5_CONNECTOR_IDENTITY_INCOMPLETE', failureClass: 'RETRYABLE', result: body });
  return { ...body.identity, accountNumber };
}
function connectedEnvironment(connected = {}) {
  const explicit = String(connected?.environment ?? '').trim().toLowerCase();
  if (explicit) return explicit;
  if (connected?.isLive === true) return 'live';
  if (connected?.isLive === false) return 'demo';
  return '';
}
function assertExpectedBrokerIdentity(connected, { expectedBrokerAccountId, expectedServerName, expectedEnvironment } = {}) {
  const expectedAccount = String(expectedBrokerAccountId ?? '').trim();
  const expectedServer = String(expectedServerName ?? '').trim();
  const expectedEnv = String(expectedEnvironment ?? '').trim().toLowerCase();
  const actualAccount = String(connected?.accountNumber ?? '').trim();
  const actualServer = String(connected?.serverName ?? '').trim();
  const actualEnv = connectedEnvironment(connected);
  if (
    (expectedAccount && actualAccount !== expectedAccount)
    || (expectedServer && actualServer !== expectedServer)
    || (expectedEnv && actualEnv !== expectedEnv)
  ) {
    throw classifiedError('MT5 connector broker identity changed since account synchronization', {
      code: 'MT5_CONNECTOR_BROKER_IDENTITY_MISMATCH', failureClass: 'TERMINAL',
    });
  }
}
function commandFor(action, resolved) {
  if (action.type === 'OPEN_POSITION') {
    const command = buildMT5OrderCommand(action, resolved);
    command.action = 'OPEN_POSITION';
    return command;
  }
  return buildMT5ManagementCommand(action, resolved || {});
}
async function persistFailure(store, key, error, nowMs, retryDelayMs) {
  const failure = {
    code: error.code || 'MT5_CONNECTOR_EXECUTION_FAILED',
    error: error.message,
    ...(error.result && typeof error.result === 'object' ? { result: error.result } : {}),
  };
  if (error.failureClass === 'RETRYABLE' && store.markRetryable) return store.markRetryable(key, failure, { nextAttemptAt: new Date(nowMs + retryDelayMs).toISOString() });
  if (error.failureClass === 'UNCERTAIN' && store.markUncertain) return store.markUncertain(key, failure);
  return store.fail(key, failure);
}

export async function executeMt5ConnectorAction(action, {
  workspaceId,
  accountRowId,
  gatewayUrl,
  controlSecret,
  expectedBrokerAccountId,
  expectedServerName,
  expectedEnvironment,
  symbolCatalog = [],
  symbolAliases = {},
  deliveryStore,
  fetchFn = fetch,
  nowMs = Date.now(),
  ttlMs = 15000,
  retryDelayMs = 15000,
  readConfirmedClose = null,
} = {}) {
  if (!workspaceId || !accountRowId || !gatewayUrl || !controlSecret) throw new TypeError('MT5 connector configuration required');
  if (!action?.idempotencyKey) throw new TypeError('idempotencyKey required');
  if (!deliveryStore?.reserve || !deliveryStore?.complete || !deliveryStore?.fail) throw new TypeError('delivery store required');
  const baseUrl = normalizeGatewayUrl(gatewayUrl);
  const connected = await identity({ baseUrl, accountRowId, controlSecret, fetchFn });
  assertExpectedBrokerIdentity(connected, { expectedBrokerAccountId, expectedServerName, expectedEnvironment });
  const catalog = Array.isArray(connected.symbols) && connected.symbols.length ? connected.symbols : symbolCatalog;
  const resolved = action.symbol ? resolveAccountSymbol(action.symbol, catalog, symbolAliases) : null;
  if (action.symbol && !resolved?.ok) {
    throw classifiedError(`MT5 broker symbol resolution failed: ${resolved?.reason || 'SYMBOL_NOT_FOUND'}`, {
      code: resolved?.reason === 'AMBIGUOUS_SYMBOL' ? 'BROKER_SYMBOL_AMBIGUOUS' : 'BROKER_SYMBOL_NOT_FOUND', failureClass: 'TERMINAL',
    });
  }
  const reservation = await deliveryStore.reserve(action.idempotencyKey, { destinationType: 'mt5_connector', action });
  if (reservation?.duplicate) return { duplicate: true, ...(reservation.result || {}) };
  if (!reservation?.ok) throw new Error('failed to reserve MT5 connector delivery');

  const envelope = buildMt5ConnectorEnvelope({
    commandId: action.idempotencyKey, workspaceId, accountId: accountRowId, brokerAccountId: connected.accountNumber,
    issuedAt: nowMs, ttlMs, command: commandFor(action, resolved),
  });
  try {
    let response;
    try {
      response = await fetchFn(`${baseUrl}/v1/mt5-commands/${encodeURIComponent(accountRowId)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${controlSecret}` },
        body: JSON.stringify(envelope), signal: AbortSignal.timeout(10000),
      });
    } catch (cause) {
      throw classifiedError('MT5 connector transport outcome uncertain', { code: 'MT5_CONNECTOR_TRANSPORT_UNCERTAIN', failureClass: 'UNCERTAIN', cause });
    }
    let body = {}; try { body = await response.json(); } catch { throw classifiedError('MT5 connector response unreadable', { code: 'MT5_CONNECTOR_RESULT_UNCERTAIN', failureClass: 'UNCERTAIN' }); }
    if (!response.ok || body?.ok === false) {
      const reason = String(body?.reason || body?.error || `HTTP_${response.status}`);
      if (action.type === 'MODIFY_POSITION' && /retcode=10025\b/i.test(reason)) {
        const result = {
          duplicate: false,
          alreadyCurrent: true,
          brokerPositionId: action.brokerPositionId != null ? String(action.brokerPositionId) : null,
          brokerOrderId: null,
          brokerDealId: null,
          fillPrice: null,
          platformSymbol: resolved?.platformSymbol ?? null,
          response: body,
        };
        await deliveryStore.complete(action.idempotencyKey, result);
        return result;
      }
      if (reason === 'MT5_CONNECTOR_OFFLINE') throw classifiedError(reason, { code: reason, failureClass: 'RETRYABLE', result: body });
      if (reason === 'MT5_RESULT_TIMEOUT') throw classifiedError(reason, { code: 'MT5_CONNECTOR_RESULT_UNCERTAIN', failureClass: 'UNCERTAIN', result: body });
      // A rejected close is not success merely because the ticket is missing.
      // Require fresh authenticated full-close history; never retry the command.
      if (action.type === 'CLOSE_POSITION' && action.brokerPositionId != null
        && (/retcode\s*=\s*10036\b/i.test(reason) || /POSITION_NOT_(FOUND|OPEN)|position (not found|already closed|does not exist)/i.test(reason))
        && typeof readConfirmedClose === 'function') {
        let proof = null;
        try { proof = await readConfirmedClose(action); } catch {}
        const positionId = String(action.brokerPositionId);
        const deals = proof?.deals;
        const initial = proof?.initialLots;
        const closed = proof?.closedLots;
        if (proof?.isOpen === false && String(proof.positionId) === positionId
          && String(proof.accountId) === connected.accountNumber
          && String(proof.serverName ?? '') === String(connected.serverName ?? '')
          && String(proof.environment ?? '').toLowerCase() === connectedEnvironment(connected)
          && proof.isLive === (connectedEnvironment(connected) === 'live')
          && ['demo', 'live'].includes(connectedEnvironment(connected))
          && typeof initial === 'number' && Number.isFinite(initial) && initial > 0
          && typeof closed === 'number' && Number.isFinite(closed) && Math.abs(initial - closed) <= 1e-8
          && Array.isArray(deals) && deals.length > 0
          && deals.every(d => String(d?.positionId) === positionId && String(d?.dealId ?? '').trim()
            && typeof d.lots === 'number' && Number.isFinite(d.lots) && d.lots > 0)
          && new Set(deals.map(d => String(d.dealId))).size === deals.length
          && Math.abs(deals.reduce((sum, d) => sum + d.lots, 0) - closed) <= 1e-8) {
          const result = { duplicate: false, reconciledClosed: true, positionClosed: true,
            brokerPositionId: positionId, brokerOrderId: null, brokerDealId: null,
            fillPrice: null, platformSymbol: resolved?.platformSymbol ?? null };
          await deliveryStore.complete(action.idempotencyKey, result);
          return result;
        }
      }
      const classified = classifyMt5RejectedReason(reason, body);
      throw classifiedError(reason, { ...classified, result: body });
    }
    const fillPrice = Number(body.fillPrice ?? body.fill_price);
    const brokerOrderId = body.orderId != null ? String(body.orderId) : body.order_id != null ? String(body.order_id) : null;
    const brokerDealId = body.dealId != null ? String(body.dealId) : body.deal_id != null ? String(body.deal_id) : null;
    const pending = action.type === 'OPEN_POSITION'
      && action.orderType !== 'MARKET'
      && Boolean(brokerOrderId)
      && !brokerDealId
      && !(Number.isFinite(fillPrice) && fillPrice > 0);
    const result = {
      duplicate: false,
      ...(pending ? { status: 'PENDING' } : {}),
      brokerPositionId: pending ? null : body.positionId != null ? String(body.positionId) : body.position_id != null ? String(body.position_id) : null,
      brokerOrderId,
      brokerDealId,
      fillPrice: Number.isFinite(fillPrice) ? fillPrice : null,
      platformSymbol: resolved?.platformSymbol ?? null,
      response: body,
    };
    await deliveryStore.complete(action.idempotencyKey, result);
    return result;
  } catch (error) {
    const classified = error?.failureClass ? error : classifiedError(error?.message, { code: 'MT5_CONNECTOR_EXECUTION_FAILED', failureClass: 'TERMINAL', cause: error });
    await persistFailure(deliveryStore, action.idempotencyKey, classified, Number(nowMs), Number(retryDelayMs));
    throw classified;
  }
}