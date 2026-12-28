import { createScheduledConnectorIdentityCache } from "./scheduled_connector_identity_cache.js";
import { createProductionExecutionDependencies as createLegacyProductionExecutionDependencies } from './production_execution_deps.js';
import { decryptConnectionCredentials } from '../security/connection_credentials.js';
import { createSupabaseDeliveryStore } from '../persistence/supabase_delivery_store.js';
import { createContextualDeliveryStore } from './destination_retry_composition.js';
import { executeMt5ConnectorAction } from '../adapters/mt5_connector_executor_v2.js';
import { accountSymbolCatalogFromProviderConfig, resolveAccountSymbol } from './account_symbol_catalog.js';
import { validateProductionRiskAction } from './production_risk_authority.js';
import { evaluateBreakEvenEligibility, isBreakEvenAction } from './break_even_safety.js';

function text(value) { return String(value ?? '').trim(); }
function workspaceOf(account = {}) { return text(account.workspace_id ?? account.workspaceId); }
function accountRef(account = {}) { return text(account.id ?? account.accountId ?? account.account_id); }
function brokerAccountIdOf(account = {}) { return text(account.account_id ?? account.brokerAccountId); }
function providerModeOf(account = {}) { return text(account.provider_mode ?? account.providerMode).toLowerCase(); }
function platformOf(account = {}) { return text(account.platform).toLowerCase(); }
function providerConfigOf(account = {}) {
  const config = account.provider_config ?? account.providerConfig;
  return config && typeof config === 'object' && !Array.isArray(config) ? config : {};
}
function sizingModeOf(account = {}) { return text(account.sizingMode ?? account.sizing_mode ?? account.lot_sizing_type).toUpperCase(); }
function safetyPolicyOf(account = {}) {
  const policy = account.safety_policy ?? account.safetyPolicy;
  return policy && typeof policy === 'object' && !Array.isArray(policy) ? policy : {};
}
function configuredPositive(policy, key) {
  const value = Number(policy?.[key]);
  return Number.isFinite(value) && value > 0;
}
function requiresDynamicExposure(account = {}) {
  const policy = safetyPolicyOf(account);
  return configuredPositive(policy, 'maxDailyLossPercent') || configuredPositive(policy, 'maxOpenRiskPercent');
}
function isMt5Connector(account = {}) {
  return platformOf(account) === 'mt5' && providerModeOf(account) === 'mt5_connector';
}
function isManagementAction(action = {}) {
  return ['MODIFY_POSITION', 'CLOSE_POSITION', 'CLOSE_PARTIAL', 'CANCEL_PENDING'].includes(text(action.type).toUpperCase());
}
function preserveManagementBrokerIdentity(action = {}, result = {}) {
  if (!isManagementAction(action) || !result || typeof result !== 'object') return result;
  return {
    ...result,
    brokerPositionId: result.brokerPositionId ?? action.brokerPositionId ?? null,
    brokerOrderId: result.brokerOrderId ?? action.brokerOrderId ?? null,
  };
}
function assertBoundConnectorAccount(account, workspaceId) {
  if (!account || typeof account !== 'object') throw new Error('production trade account is required');
  if (workspaceOf(account) !== workspaceId) throw new Error('production execution workspace mismatch');
  const brokerAccountId = brokerAccountIdOf(account);
  const status = text(providerConfigOf(account).status).toLowerCase();
  if (!accountRef(account) || !brokerAccountId || brokerAccountId.toLowerCase().startsWith('pending:') || status !== 'connected') {
    const error = new Error('MT5 connector trade account is not synchronized and connected');
    error.code = 'MT5_CONNECTOR_NOT_CONNECTED';
    throw error;
  }
}

async function loadConnectorCredentials(account, env, decryptCredentialsFn) {
  const masterKey = text(env.TRADING_MASTER_KEY);
  const ciphertext = text(account.credential_ciphertext ?? account.credentialCiphertext);
  if (!masterKey || !ciphertext) throw new Error('production broker credentials are unavailable');
  try {
    return await decryptCredentialsFn('mt5_connector', ciphertext, masterKey);
  } catch {
    throw new Error('production broker credentials are unavailable');
  }
}

function normalizeGatewayUrl(value) {
  const raw = text(value).replace(/\/+$/, '');
  if (!raw) throw new Error('MT5 connector gateway URL is not configured');
  let parsed;
  try { parsed = new URL(raw); } catch { throw new Error('MT5 connector gateway URL is invalid'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('MT5 connector gateway URL must use clean https');
  }
  return parsed.toString().replace(/\/$/, '');
}

async function readJson(response, label) {
  let body;
  try { body = await response.json(); }
  catch { throw new Error(`${label} returned invalid JSON`); }
  if (!response.ok || body?.ok === false) throw new Error(`${label} request failed: ${body?.reason || response.status}`);
  return body;
}

async function loadConnectorIdentity({ account, credentials, fetchFn }) {
  const baseUrl = normalizeGatewayUrl(credentials.gatewayUrl);
  const controlSecret = text(credentials.controlSecret);
  if (!controlSecret) throw new Error('MT5 connector control credential is unavailable');
  const rowId = accountRef(account);
  let response;
  try {
    response = await fetchFn(`${baseUrl}/v1/mt5-connections/${encodeURIComponent(rowId)}`, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${controlSecret}` },
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    const error = new Error('MT5 connector identity is unavailable');
    error.code = 'BROKER_RISK_CONTEXT_UNAVAILABLE';
    throw error;
  }
  const body = await readJson(response, 'MT5 connector identity');
  if (String(body.accountRowId ?? '') !== rowId || body.online !== true) {
    const error = new Error('MT5 connector identity mismatch or offline');
    error.code = 'BROKER_RISK_CONTEXT_UNAVAILABLE';
    throw error;
  }
  const identity = body.identity && typeof body.identity === 'object' ? body.identity : {};
  if (text(identity.accountNumber) !== brokerAccountIdOf(account)) {
    const error = new Error('MT5 connector broker account identity mismatch');
    error.code = 'BROKER_RISK_CONTEXT_UNAVAILABLE';
    throw error;
  }
  const expectedServer = text(account.server_name ?? account.serverName);
  if (expectedServer && text(identity.serverName) !== expectedServer) {
    const error = new Error('MT5 connector broker server identity mismatch');
    error.code = 'BROKER_RISK_CONTEXT_UNAVAILABLE';
    throw error;
  }
  return { baseUrl, controlSecret, identity };
}

function currentMarketPrice(action, tick = {}) {
  const side = text(action?.side).toUpperCase();
  const preferred = side === 'BUY' ? tick.ask : side === 'SELL' ? tick.bid : null;
  for (const value of [preferred, tick.last, tick.ask, tick.bid]) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
  }
  return undefined;
}

function breakEvenTriggerPrice(action, tick = {}) {
  const side = text(action?.side).toUpperCase();
  const preferred = side === 'BUY' ? tick.bid : side === 'SELL' ? tick.ask : null;
  for (const value of [preferred, tick.last]) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
  }
  return undefined;
}

function instrumentForRisk(resolved, contextSymbol = {}) {
  const symbol = { ...resolved, ...contextSymbol };
  return {
    ...symbol,
    platformSymbol: text(symbol.platformSymbol),
    tickSize: Number(symbol.tickSize),
    tickValuePerLot: Number(symbol.tickValueLoss ?? symbol.tickValueLossPerLot ?? symbol.tickValue ?? symbol.tickValuePerLot),
    tickValueLossPerLot: Number(symbol.tickValueLoss ?? symbol.tickValueLossPerLot ?? symbol.tickValue ?? symbol.tickValuePerLot),
    tickValueProfitPerLot: Number(symbol.tickValueProfit ?? symbol.tickValueProfitPerLot ?? symbol.tickValue ?? symbol.tickValuePerLot),
    minLots: Number(symbol.minLots ?? symbol.minVolume),
    maxLots: Number(symbol.maxLots ?? symbol.maxVolume),
    stepLots: Number(symbol.stepLots ?? symbol.stepVolume),
    contractSize: Number(symbol.contractSize),
  };
}

async function loadMt5ConnectorRiskContext({ account, action, credentials, fetchFn, includeExposure = false }) {
  const connection = await loadConnectorIdentity({ account, credentials, fetchFn });
  const persisted = accountSymbolCatalogFromProviderConfig(providerConfigOf(account));
  const liveCatalog = Array.isArray(connection.identity.symbols) && connection.identity.symbols.length
    ? connection.identity.symbols
    : persisted.catalog;
  const resolved = resolveAccountSymbol(action.symbol, liveCatalog, persisted.aliases);
  if (!resolved.ok) {
    const error = new Error(`broker risk context unavailable: ${resolved.reason || 'symbol resolution failed'}`);
    error.code = 'BROKER_RISK_CONTEXT_UNAVAILABLE';
    throw error;
  }
  let response;
  try {
    response = await fetchFn(`${connection.baseUrl}/v1/mt5-context/${encodeURIComponent(accountRef(account))}?symbol=${encodeURIComponent(resolved.platformSymbol)}${includeExposure ? '&includeExposure=true' : ''}`, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${connection.controlSecret}` },
      signal: AbortSignal.timeout(7000),
    });
  } catch {
    const error = new Error('broker risk context unavailable: MT5 connector context request failed');
    error.code = 'BROKER_RISK_CONTEXT_UNAVAILABLE';
    throw error;
  }
  // A gateway-generated timeout is a classified transient provider failure.
  // Do not classify 404, 409, malformed responses or offline identities as transient.
  if (includeExposure && response.status === 504) {
    let timeoutBody = null;
    try { timeoutBody = await response.clone().json(); } catch {}
    if (text(timeoutBody?.reason) === 'MT5_CONTEXT_TIMEOUT') {
      const error = new Error('MT5 exposure provider timed out');
      error.code = 'EXPOSURE_PROVIDER_TEMPORARY_UNAVAILABLE';
      throw error;
    }
  }
  const body = await readJson(response, 'MT5 connector context');
  if (String(body.accountRowId ?? '') !== accountRef(account)) {
    const error = new Error('broker risk context unavailable: MT5 connector context account mismatch');
    error.code = 'BROKER_RISK_CONTEXT_UNAVAILABLE';
    throw error;
  }
  const context = body.context && typeof body.context === 'object' ? body.context : {};
  if (text(context?.account?.accountNumber) !== brokerAccountIdOf(account)) {
    const error = new Error('broker risk context unavailable: MT5 broker account mismatch');
    error.code = 'BROKER_RISK_CONTEXT_UNAVAILABLE';
    throw error;
  }
  return {
    exposure: context.exposure ?? null,
    brokerAccount: context.account || {},
    instrument: instrumentForRisk(resolved, context.symbol || {}),
    currentMarketPrice: currentMarketPrice(action, context.tick || {}),
    breakEvenMarketPrice: breakEvenTriggerPrice(action, context.tick || {}),
  };
}

function deliveryStoreFor({ factory, supabase, workspaceId, account, tradingEventId, groupId }) {
  const id = accountRef(account);
  const baseStore = factory(supabase, {
    workspaceId,
    destinationType: 'mt5',
    destinationRef: `trade-account:${id}`,
    tradingEventId: tradingEventId || null,
  });
  return createContextualDeliveryStore(baseStore, {
    accountId: id,
    groupId: text(groupId) || null,
    destinationType: 'mt5',
  });
}

export function createProductionExecutionDependencies(config = {}, overrides = {}) {
  const {
    decryptCredentialsFn = decryptConnectionCredentials,
    deliveryStoreFactory = null,
    mt5ConnectorExecutor = executeMt5ConnectorAction,
    exposureLoader = null,
    fetchFn = fetch,
  } = overrides;
  const effectiveDeliveryStoreFactory = deliveryStoreFactory || (config.persistenceRuntime
    ? (_supabase, options) => config.persistenceRuntime.delivery(options)
    : createSupabaseDeliveryStore);
  const base = createLegacyProductionExecutionDependencies(config, {
    ...overrides,
    decryptCredentialsFn,
    deliveryStoreFactory: effectiveDeliveryStoreFactory,
    exposureLoader,
    fetchFn,
  });
  const env = config.env || {};
  const supabase = config.supabase;
  const workspaceId = text(config.workspaceId);
  const tradingEventId = text(config.tradingEventId);

  const freshObservationConnection = async (account) => {
    const credentials = await loadConnectorCredentials(account, env, decryptCredentialsFn);
    return loadConnectorIdentity({ account, credentials, fetchFn });
  };
  const scheduledConnection = createScheduledConnectorIdentityCache({ load: freshObservationConnection });
  const observationConnection = (account, input) =>
    config.scheduledObservations === true && input.scheduledObservation === true
      ? scheduledConnection(account) : freshObservationConnection(account);

  async function loadExposure(account, action) {
    if (typeof exposureLoader === 'function') {
      let exposure;
      try {
        exposure = await exposureLoader({ workspaceId, tradingEventId: tradingEventId || null, account, action });
      } catch (error) {
        // Owner opt-in applies only to a real provider's explicit transient failure.
        // Never mask missing implementation, malformed data, authentication errors,
        // or known policy violations.
        const transientCodes = new Set(['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'EXPOSURE_PROVIDER_TEMPORARY_UNAVAILABLE']);
        if (safetyPolicyOf(account).allowTransientExposureZeroFallback === true
            && transientCodes.has(text(error?.code).toUpperCase())) {
          return { currentDailyPnlPercent: 0, currentOpenRiskPercent: 0 };
        }
        throw error;
      }
      // An external authority must provide actual finite numeric measurements.
      // Number(null), Number('') and Number(false) otherwise silently become zero.
      const daily = exposure?.currentDailyPnlPercent;
      const open = exposure?.currentOpenRiskPercent;
      if (typeof daily !== 'number' || typeof open !== 'number'
          || !Number.isFinite(daily) || !Number.isFinite(open) || open < 0) {
        const error = new Error('authoritative production exposure context is incomplete');
        error.code = 'BROKER_EXPOSURE_CONTEXT_INCOMPLETE';
        throw error;
      }
      return { currentDailyPnlPercent: daily, currentOpenRiskPercent: open };
    }
    if (requiresDynamicExposure(account)) {
      // The default provider is the authenticated live MT5 connector. A missing
      // connector implementation is not a transient outage and never qualifies
      // for owner opt-in zero fallback.
      const credentials = await loadConnectorCredentials(account, env, decryptCredentialsFn);
      let context;
      try {
        context = await loadMt5ConnectorRiskContext({ account, action, credentials, fetchFn, includeExposure: true });
      } catch (error) {
        // The opt-in is limited to an explicit, classified temporary provider
        // outage; missing endpoints, offline connectors and malformed responses
        // are implementation/identity failures, not zero-exposure evidence.
        if (safetyPolicyOf(account).allowTransientExposureZeroFallback === true
            && text(error?.code) === 'EXPOSURE_PROVIDER_TEMPORARY_UNAVAILABLE') {
          return { currentDailyPnlPercent: 0, currentOpenRiskPercent: 0 };
        }
        throw error;
      }
      const exposure = context.exposure;
      if (!exposure || typeof exposure !== 'object') {
        const error = new Error('MT5 connector exposure implementation unavailable');
        error.code = 'BROKER_EXPOSURE_PROVIDER_UNIMPLEMENTED';
        throw error;
      }
      const daily = exposure.currentDailyPnlPercent;
      const open = exposure.currentOpenRiskPercent;
      if (typeof daily !== 'number' || typeof open !== 'number' || !Number.isFinite(daily) || !Number.isFinite(open) || open < 0) {
        const error = new Error('MT5 connector exposure context is invalid');
        error.code = 'BROKER_EXPOSURE_CONTEXT_INVALID';
        throw error;
      }
      return { currentDailyPnlPercent: daily, currentOpenRiskPercent: open };
    }
    return { currentDailyPnlPercent: 0, currentOpenRiskPercent: 0 };
  }

  async function riskMaterializer(input = {}) {
    const account = input.account;
    if (!isMt5Connector(account)) return base.riskMaterializer(input);
    if (text(input.workspaceId) !== workspaceId) throw new Error('production execution workspace mismatch');
    assertBoundConnectorAccount(account, workspaceId);
    const action = input.action;
    if (!action || typeof action !== 'object') throw new TypeError('canonical action is required');
    const exposure = isManagementAction(action)
      ? { currentDailyPnlPercent: 0, currentOpenRiskPercent: 0 }
      : await loadExposure(account, action);

    if (isBreakEvenAction(action)) {
      const credentials = await loadConnectorCredentials(account, env, decryptCredentialsFn);
      const context = await loadMt5ConnectorRiskContext({ account, action, credentials, fetchFn });
      const eligibility = evaluateBreakEvenEligibility({
        side: action.side,
        entryPrice: action.entryPrice,
        marketPrice: context.breakEvenMarketPrice,
      });
      if (!eligibility.allowed) {
        return {
          allowed: false,
          reason: eligibility.reason,
          policyRequest: { symbol: action.symbol, actionKind: 'REDUCE_RISK' },
        };
      }
    }

    const riskSized = ['RISK_PERCENT', 'EQUITY_RISK_PERCENT', 'BALANCE_RISK_PERCENT', 'FIXED_RISK'].includes(sizingModeOf(account));
    if (!riskSized || text(action.type).toUpperCase() !== 'OPEN_POSITION') {
      const result = validateProductionRiskAction({ account, action, brokerAccount: {}, instrument: {}, exposure });
      return { ...result, policyRequest: result.policyContext };
    }
    const credentials = await loadConnectorCredentials(account, env, decryptCredentialsFn);
    const context = await loadMt5ConnectorRiskContext({ account, action, credentials, fetchFn });
    const result = validateProductionRiskAction({ account, action, ...context, exposure });
    return { ...result, policyRequest: result.policyContext };
  }

  async function dispatchAction(input = {}) {
    const account = input.account;
    const action = input.action;
    if (!action || typeof action !== 'object') throw new TypeError('canonical action is required');
    if (!isMt5Connector(account)) {
      const result = await base.dispatchAction(input);
      return preserveManagementBrokerIdentity(action, result);
    }
    if (text(input.workspaceId) !== workspaceId) throw new Error('production execution workspace mismatch');
    assertBoundConnectorAccount(account, workspaceId);
    const credentials = await loadConnectorCredentials(account, env, decryptCredentialsFn);
    const gatewayUrl = normalizeGatewayUrl(credentials.gatewayUrl);
    const controlSecret = text(credentials.controlSecret);
    if (!controlSecret) throw new Error('MT5 connector control credential is unavailable');
    const symbols = accountSymbolCatalogFromProviderConfig(providerConfigOf(account));
    const deliveryStore = deliveryStoreFor({
      factory: effectiveDeliveryStoreFactory,
      supabase,
      workspaceId,
      account,
      tradingEventId,
      groupId: input.groupId,
    });
    const result = await mt5ConnectorExecutor(action, {
      workspaceId,
      accountRowId: accountRef(account),
      gatewayUrl,
      controlSecret,
      expectedBrokerAccountId: brokerAccountIdOf(account),
      expectedServerName: text(account.server_name ?? account.serverName),
      expectedEnvironment: text(account.environment),
      symbolCatalog: symbols.catalog,
      symbolAliases: symbols.aliases,
      catalog: symbols.catalog,
      aliases: symbols.aliases,
      deliveryStore,
      fetchFn,
      readConfirmedClose: (requestedAction) => readBrokerPositionCloseStatus({
        workspaceId, account, brokerPositionId: requestedAction.brokerPositionId,
        symbol: requestedAction.symbol, side: requestedAction.side,
      }),
    });
    return preserveManagementBrokerIdentity(action, result);
  }

  async function readPendingOrderLifecycleStatus(input = {}) {
    const account = input.account;
    if (!isMt5Connector(account)) return base.readPendingOrderLifecycleStatus(input);
    if (text(input.workspaceId) !== workspaceId) throw new Error('production execution workspace mismatch');
    assertBoundConnectorAccount(account, workspaceId);
    const expectedEnvironment = text(account.environment).toLowerCase();
    if (!['demo', 'live'].includes(expectedEnvironment)) return { status: 'UNRESOLVED' };
    const expectedIsLive = expectedEnvironment === 'live';
    const connection = await observationConnection(account, input);
    if (connection.identity.isLive !== expectedIsLive) return { status: 'UNRESOLVED' };
    const orderId = text(input.brokerOrderId);
    if (!/^[0-9]+$/.test(orderId)) throw new Error('MT5 broker order id is invalid');
    let response;
    try {
      response = await fetchFn(`${connection.baseUrl}/v1/mt5-order-status/${encodeURIComponent(accountRef(account))}`, {
        method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${connection.controlSecret}` },
        body: JSON.stringify({ brokerOrderId: orderId }), signal: AbortSignal.timeout(8000),
      });
    } catch { throw new Error('MT5 connector order lifecycle request failed'); }
    const body = await readJson(response, 'MT5 connector order lifecycle');
    const snapshot = body.snapshot;
    if (String(body.accountRowId || '') !== accountRef(account) || !snapshot || snapshot.isLive !== expectedIsLive
      || text(snapshot.accountId) !== brokerAccountIdOf(account) || text(snapshot.serverName) !== text(account.server_name ?? account.serverName)
      || text(snapshot.brokerOrderId) !== orderId || text(snapshot.environment).toLowerCase() !== expectedEnvironment) {
      return { status: 'UNRESOLVED' };
    }
    return snapshot;
  }

  async function readBrokerPositionCloseStatus(input = {}) {
    const account = input.account;
    if (!isMt5Connector(account)) return base.readBrokerPositionCloseStatus(input);
    if (text(input.workspaceId) !== workspaceId) throw new Error('production execution workspace mismatch');
    assertBoundConnectorAccount(account, workspaceId);
    const expectedEnvironment = text(account.environment).toLowerCase();
    if (!['demo', 'live'].includes(expectedEnvironment)) return { status: 'UNRESOLVED' };
    const connection = await observationConnection(account, input);
    const positionId = text(input.brokerPositionId);
    if (!/^\d+$/.test(positionId) || connection.identity.isLive !== (expectedEnvironment === 'live')) return { status: 'UNRESOLVED' };
    let response;
    try {
      response = await fetchFn(`${connection.baseUrl}/v1/mt5-position-close/${encodeURIComponent(accountRef(account))}`, {
        method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${connection.controlSecret}` },
        body: JSON.stringify({ positionId, openedAt: input.openedAt ?? null }), signal: AbortSignal.timeout(8000),
      });
    } catch { throw new Error('MT5 connector position close history request failed'); }
    const body = await readJson(response, 'MT5 connector position close history');
    const snapshot = body.snapshot;
    if (String(body.accountRowId || '') !== accountRef(account) || !snapshot || snapshot.isLive !== (expectedEnvironment === 'live')
      || text(snapshot.accountId) !== brokerAccountIdOf(account) || text(snapshot.serverName) !== text(account.server_name ?? account.serverName)
      || text(snapshot.positionId) !== positionId || text(snapshot.environment).toLowerCase() !== expectedEnvironment) return { status: 'UNRESOLVED' };
    return snapshot;
  }

  async function readBrokerPositionStatus(input = {}) {
    const account = input.account;
    if (!isMt5Connector(account)) return base.readBrokerPositionStatus(input);
    if (text(input.workspaceId) !== workspaceId) throw new Error('production execution workspace mismatch');
    assertBoundConnectorAccount(account, workspaceId);
    const expectedEnvironment = text(account.environment).toLowerCase();
    if (!['demo', 'live'].includes(expectedEnvironment)) return { status: 'UNRESOLVED' };
    const connection = await observationConnection(account, input);
    const positionId = text(input.brokerPositionId);
    if (!/^\d+$/.test(positionId) || connection.identity.isLive !== (expectedEnvironment === 'live')) return { status: 'UNRESOLVED' };
    let response;
    try {
      response = await fetchFn(`${connection.baseUrl}/v1/mt5-position-status/${encodeURIComponent(accountRef(account))}`, {
        method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${connection.controlSecret}` },
        body: JSON.stringify({ positionId }), signal: AbortSignal.timeout(8000),
      });
    } catch { throw new Error('MT5 connector position status request failed'); }
    const body = await readJson(response, 'MT5 connector position status');
    const snapshot = body.snapshot;
    if (String(body.accountRowId || '') !== accountRef(account) || !snapshot || snapshot.isLive !== (expectedEnvironment === 'live')
      || text(snapshot.accountId) !== brokerAccountIdOf(account) || text(snapshot.serverName) !== text(account.server_name ?? account.serverName)
      || text(snapshot.positionId) !== positionId || text(snapshot.environment).toLowerCase() !== expectedEnvironment) return { status: 'UNRESOLVED' };
    return snapshot;
  }

  return { ...base, riskMaterializer, dispatchAction, readPendingOrderLifecycleStatus, readBrokerPositionCloseStatus, readBrokerPositionStatus };
}
