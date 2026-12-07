import test from 'node:test';
import assert from 'node:assert/strict';
import { createV1SimulationDependencies, waitForCTraderPlanningPrice } from '../src/pipeline/v1_simulation_deps.js';

test('cTrader planning waits past a one-sided first spot event until the requested side quote is available', async () => {
  const events = [
    { payloadType: 2131, payload: { symbolId: 75, bid: 4368496000 } },
    { payloadType: 2131, payload: { symbolId: 75, ask: 4368596000 } },
  ];
  const session = {
    waitForEvent: async (predicate) => {
      const next = events.shift();
      assert.ok(next);
      assert.equal(predicate(next), true);
      return next;
    },
  };
  const quote = {};
  const marketData = {
    handleSpotEvent(message) {
      if (message.payload.bid != null) quote.bid = message.payload.bid / 100000;
      if (message.payload.ask != null) quote.ask = message.payload.ask / 100000;
    },
    marketPriceFor(_symbol, side) {
      return side === 'BUY' ? quote.ask ?? null : quote.bid ?? null;
    },
  };

  const price = await waitForCTraderPlanningPrice({
    session,
    marketData,
    symbolId: 75,
    platformSymbol: 'Volatility 75 Index',
    side: 'BUY',
    timeoutMs: 5000,
  });

  assert.equal(price, 43685.96);
  assert.equal(events.length, 0);
});

function baseEnv() {
  return {
    TRADE_STATE_INTERNAL_TOKEN: 'internal-secret',
    TRADE_STATE_NAMESPACE: {
      idFromName: (name) => `id:${name}`,
      get: () => ({ fetch: async () => new Response('{}', { status: 404 }) }),
    },
  };
}

function demoFixedAccount({ catalog = [], aliases = {} } = {}) {
  return {
    environment: 'demo',
    lot_sizing_type: 'fixed',
    lot_value: 0.01,
    provider_config: {
      symbolCatalog: catalog,
      symbolAliases: aliases,
      symbolCatalogUpdatedAt: '2026-09-14T00:00:00.000Z',
    },
  };
}

test('V1 simulation dependencies expose authenticated workspace-scoped matched-group reads for fast-entry completion', async () => {
  const calls = [];
  const group = { id: 'group/fast 1', tradeAccountId: 'acct-1', incomplete: true };
  const stub = {
    fetch: async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method, headers: init.headers });
      return new Response(JSON.stringify(group), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
  const env = {
    TRADE_STATE_INTERNAL_TOKEN: 'internal-secret',
    TRADE_STATE_NAMESPACE: {
      idFromName: (name) => `id:${name}`,
      get: () => stub,
    },
  };
  const supabase = { from() { throw new Error('database should not be used for group read'); } };

  const deps = await createV1SimulationDependencies({
    env,
    supabase,
    event: { workspace_hint: 'workspace-1' },
  });

  assert.equal(typeof deps.stateStore.getGroup, 'function');
  assert.deepEqual(await deps.stateStore.getGroup('group/fast 1'), group);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.match(calls[0].url, /\/groups\/group%2Ffast%201$/);
  assert.equal(calls[0].headers['x-mkety-internal-token'], 'internal-secret');
  assert.equal(calls[0].headers['x-mkety-workspace-id'], 'workspace-1');
});

test('fixed-lot DEMO planning derives a bounded lot-only instrument only after destination catalog support is proven', async () => {
  const deps = await createV1SimulationDependencies({
    env: baseEnv(),
    supabase: { from() { throw new Error('database should not be used for instrument fallback'); } },
    event: { workspace_hint: 'workspace-1' },
  });

  const instrument = await deps.instrumentProvider(demoFixedAccount({
    catalog: [{ platformSymbol: 'XAUUSD' }],
  }), { symbol: { canonical: 'XAUUSD' } });

  assert.deepEqual(instrument, {
    canonical: 'XAUUSD',
    platformSymbol: 'XAUUSD',
    minLots: 0.01,
    maxLots: 0.01,
    stepLots: 0.01,
  });
});

test('risk-sized account planning preserves cash and percent budgets without inventing lot constraints', async () => {
  const deps = await createV1SimulationDependencies({
    env: baseEnv(),
    supabase: { from() { throw new Error('database should not be used for instrument fallback'); } },
    event: { workspace_hint: 'workspace-1' },
  });
  for (const lot_sizing_type of ['risk_percent', 'equity_risk_percent', 'balance_risk_percent', 'fixed_risk']) {
    for (const riskMode of ['fixed_cash', 'percent']) {
      const account = {
        ...demoFixedAccount({ catalog: [{ platformSymbol: 'EURUSD', minLots: 0.01, maxLots: 100, stepLots: 0.01 }] }),
        lot_sizing_type, lot_value: 50,
        lot_sizing_config: { riskMode, riskBasis: 'balance' },
      };
      assert.deepEqual(await deps.instrumentProvider(account, { symbol: { canonical: 'EURUSD' } }), {
        canonical: 'EURUSD', platformSymbol: 'EURUSD',
      });
      await assert.rejects(
        () => deps.instrumentProvider(account, { symbol: { canonical: 'XAUUSD' } }),
        (error) => error.code === 'DESTINATION_SYMBOL_NOT_SUPPORTED',
      );
    }
  }
});

test('destination catalog resolves canonical Deriv synthetic against the raw broker symbol before planning', async () => {
  const deps = await createV1SimulationDependencies({
    env: baseEnv(),
    supabase: { from() { throw new Error('database should not be used for instrument fallback'); } },
    event: { workspace_hint: 'workspace-1' },
  });

  const instrument = await deps.instrumentProvider(demoFixedAccount({
    catalog: [
      { platformSymbol: 'Volatility 75 Index' },
      { platformSymbol: 'Volatility 75 (1s) Index' },
    ],
  }), { symbol: { canonical: 'DERIV:VOLATILITY_75' } });

  assert.equal(instrument.canonical, 'DERIV:VOLATILITY_75');
  assert.equal(instrument.platformSymbol, 'Volatility 75 Index');
});

test('planning blocks an instrument that the routed destination account does not advertise', async () => {
  const deps = await createV1SimulationDependencies({
    env: baseEnv(),
    supabase: { from() { throw new Error('database should not be used for instrument fallback'); } },
    event: { workspace_hint: 'workspace-1' },
  });

  await assert.rejects(() => deps.instrumentProvider(demoFixedAccount({
    catalog: [{ platformSymbol: 'XAUUSD' }],
  }), { symbol: { canonical: 'DERIV:VOLATILITY_75' } }), (error) => {
    assert.equal(error.code, 'DESTINATION_SYMBOL_NOT_SUPPORTED');
    assert.match(error.message, /SYMBOL_NOT_FOUND/);
    return true;
  });
});

test('planning fails closed when a routed destination has no authoritative symbol catalog', async () => {
  const deps = await createV1SimulationDependencies({
    env: baseEnv(),
    supabase: { from() { throw new Error('database should not be used for instrument fallback'); } },
    event: { workspace_hint: 'workspace-1' },
  });

  await assert.rejects(() => deps.instrumentProvider(demoFixedAccount(), { symbol: { canonical: 'XAUUSD' } }), (error) => {
    assert.equal(error.code, 'DESTINATION_SYMBOL_CATALOG_UNAVAILABLE');
    return true;
  });
});

test('planning fails closed when destination broker symbol resolution is ambiguous', async () => {
  const deps = await createV1SimulationDependencies({
    env: baseEnv(),
    supabase: { from() { throw new Error('database should not be used for instrument fallback'); } },
    event: { workspace_hint: 'workspace-1' },
  });

  await assert.rejects(() => deps.instrumentProvider(demoFixedAccount({
    catalog: [
      { platformSymbol: 'm.XAUUSD' },
      { platformSymbol: 'XAUUSD.r' },
    ],
  }), { symbol: { canonical: 'XAUUSD' } }), (error) => {
    assert.equal(error.code, 'DESTINATION_SYMBOL_AMBIGUOUS');
    assert.match(error.message, /AMBIGUOUS_SYMBOL/);
    return true;
  });
});

test('LIVE fixed-lot planning derives broker volume constraints from the authoritative destination catalog', async () => {
  const deps = await createV1SimulationDependencies({
    env: baseEnv(),
    supabase: { from() { throw new Error('database should not be used for instrument fallback'); } },
    event: { workspace_hint: 'workspace-1' },
  });

  const instrument = await deps.instrumentProvider({
    environment: 'live',
    lot_sizing_type: 'fixed',
    lot_value: 0.01,
    provider_config: {
      symbolCatalog: [{
        platformSymbol: 'BTCUSD',
        tradable: true,
        minLots: 0.01,
        maxLots: 500,
        stepLots: 0.01,
        tickSize: 0.01,
        contractSize: 1,
      }],
    },
  }, { symbol: { canonical: 'BTCUSD' } });

  assert.equal(instrument.canonical, 'BTCUSD');
  assert.equal(instrument.platformSymbol, 'BTCUSD');
  assert.equal(instrument.minLots, 0.01);
  assert.equal(instrument.maxLots, 500);
  assert.equal(instrument.stepLots, 0.01);
});

test('LIVE fixed-lot planning still fails closed for symbols absent from the authoritative destination catalog', async () => {
  const deps = await createV1SimulationDependencies({
    env: baseEnv(),
    supabase: { from() { throw new Error('database should not be used for instrument fallback'); } },
    event: { workspace_hint: 'workspace-1' },
  });

  await assert.rejects(() => deps.instrumentProvider({
    environment: 'live',
    lot_sizing_type: 'fixed',
    lot_value: 0.01,
    provider_config: { symbolCatalog: [{ platformSymbol: 'XAUUSD', tradable: true, minLots: 0.01, maxLots: 100, stepLots: 0.01 }] },
  }, { symbol: { canonical: 'BTCUSD' } }), (error) => {
    assert.equal(error.code, 'DESTINATION_SYMBOL_NOT_SUPPORTED');
    return true;
  });
});

test('follower link lookup failure preserves explicit parent route and omits follower fanout', async () => {
  const parent = {
    id: 'parent-a', workspace_id: 'workspace-1', platform: 'mt5', is_active: true,
    lot_sizing_type: 'fixed', lot_value: 0.1,
    provider_config: { symbolCatalog: [{ canonical: 'XAUUSD', platformSymbol: 'XAUUSD', tradable: true, minLots: 0.01, maxLots: 10, stepLots: 0.01 }] },
  };
  const supabase = {
    from(table) {
      if (table === 'source_destination_routes') return {
        select() { return this; }, eq() { return this; },
        order: async () => ({ data: [{ destination_id: 'dest-1', priority: 1 }], error: null }),
      };
      if (table === 'trading_destinations') return {
        select() { return this; }, eq() { return this; },
        in: async () => ({ data: [{ id: 'dest-1', destination_ref: 'parent-a', destination_type: 'broker_account', is_active: true }], error: null }),
      };
      if (table === 'trading_account_followers') return {
        select() { return this; }, eq() { return this; }, in() { return this; },
        order: async () => ({ data: null, error: { message: 'temporary follower storage failure' } }),
      };
      if (table === 'trade_accounts') return {
        select() { return this; }, eq() { return this; },
        in: async () => ({ data: [parent], error: null }),
      };
      throw new Error('unexpected table ' + table);
    },
  };
  const deps = await createV1SimulationDependencies({
    env: { ...baseEnv(), PORTAL_ACCOUNT_FOLLOWERS_ENABLED: 'true' },
    supabase,
    sourceId: 'source-1',
    event: { workspace_hint: 'workspace-1' },
  });

  const accounts = await deps.accountProvider();
  assert.deepEqual(accounts.map((row) => row.id), ['parent-a']);
});

test('one batched follower lookup decorates follower risk policy without a second query', async () => {
  const catalog = [{ canonical: 'XAUUSD', platformSymbol: 'XAUUSD', tradable: true, minLots: 0.01, maxLots: 10, stepLots: 0.01 }];
  const accountRows = ['parent-a', 'follower-a'].map((id) => ({
    id, workspace_id: 'workspace-1', platform: 'mt5', is_active: true,
    lot_sizing_type: 'risk_percent', lot_value: 5,
    provider_config: { symbolCatalog: catalog },
  }));
  let followerLookupCount = 0;
  const supabase = {
    from(table) {
      if (table === 'source_destination_routes') return {
        select() { return this; }, eq() { return this; },
        order: async () => ({ data: [{ destination_id: 'dest-1', priority: 1 }], error: null }),
      };
      if (table === 'trading_destinations') return {
        select() { return this; }, eq() { return this; },
        in: async () => ({ data: [{ id: 'dest-1', destination_ref: 'parent-a', destination_type: 'broker_account', is_active: true }], error: null }),
      };
      if (table === 'trading_account_followers') {
        followerLookupCount += 1;
        return {
          select() { return this; }, eq() { return this; }, in() { return this; },
          order: async () => ({
            data: [{ follower_account_id: 'follower-a', parent_account_id: 'parent-a', lot_multiplier: 1, fixed_lot: null, risk_mode: 'equity_percent', risk_percent: 1, risk_amount: null, risk_basis: 'balance', enabled: true }],
            error: null,
          }),
        };
      }
      if (table === 'trade_accounts') return {
        select() { return this; }, eq() { return this; },
        in: async () => ({ data: accountRows, error: null }),
      };
      throw new Error('unexpected table ' + table);
    },
  };
  const deps = await createV1SimulationDependencies({
    env: { ...baseEnv(), PORTAL_ACCOUNT_FOLLOWERS_ENABLED: 'true' },
    supabase,
    sourceId: 'source-1',
    event: { workspace_hint: 'workspace-1' },
  });

  const accounts = await deps.accountProvider();
  assert.deepEqual(accounts.map((row) => row.id), ['parent-a', 'follower-a']);
  assert.equal(accounts[1].followerLink.risk_mode, 'equity_percent');
  assert.equal(accounts[1].copiedFromAccountId, 'parent-a');
  assert.equal(followerLookupCount, 1);
});

test('routed cTrader account hydrates a missing broker catalog before planning', async () => {
  const account = {
    id: 'acct-ctrader-demo',
    workspace_id: 'workspace-1',
    platform: 'ctrader',
    provider_mode: 'ctrader_oauth',
    environment: 'demo',
    lot_sizing_type: 'fixed',
    lot_value: 0.01,
    is_active: true,
    provider_config: {},
  };
  const updates = [];
  const supabase = {
    from(table) {
      if (table === 'source_destination_routes') {
        return {
          select() { return this; }, eq() { return this; }, order: async () => ({ data: [{ destination_id: 'dest-1', priority: 1 }], error: null }),
        };
      }
      if (table === 'trading_destinations') {
        return {
          select() { return this; }, eq() { return this; }, in: async () => ({ data: [{ id: 'dest-1', destination_ref: 'acct-ctrader-demo', destination_type: 'broker_account', is_active: true }], error: null }),
        };
      }
      if (table === 'trade_accounts') {
        return {
          select() { return this; },
          eq() { return this; },
          in: async () => ({ data: [account], error: null }),
          update(value) { updates.push(value); return { eq() { return this; }, select: async () => ({ data: null, error: null }) }; },
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
  const hydratedCatalog = [{
    platformSymbol: 'XAUUSD', platformId: 41, tradable: true,
    raw: { symbolId: 41, symbolName: 'XAUUSD', brokerPayload: 'must-not-be-persisted' },
  }];
  const compactCatalog = [{ platformSymbol: 'XAUUSD', platformId: 41, tradable: true, aliases: [] }];
  const deps = await createV1SimulationDependencies({
    env: baseEnv(),
    supabase,
    sourceId: 'source-1',
    event: { workspace_hint: 'workspace-1' },
    accountCatalogLoader: async (candidate) => {
      assert.equal(candidate.id, 'acct-ctrader-demo');
      return { catalog: hydratedCatalog, aliases: {} };
    },
  });

  const [routed] = await deps.accountProvider();
  const instrument = await deps.instrumentProvider(routed, { symbol: { canonical: 'XAUUSD' } });

  assert.equal(instrument.platformSymbol, 'XAUUSD');
  assert.deepEqual(routed.provider_config.symbolCatalog, compactCatalog);
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].provider_config.symbolCatalog, compactCatalog);
  assert.equal(JSON.stringify(updates[0].provider_config).includes('must-not-be-persisted'), false);
});


test('real broker planning ignores static simulation price fixtures so they cannot suppress valid TP legs', async () => {
  const deps = await createV1SimulationDependencies({
    env: {
      ...baseEnv(),
      TRADING_V1_SIMULATION_PRICES: JSON.stringify({ XAUUSD: 2500 }),
    },
    supabase: { from() { throw new Error('database should not be used for price fixture test'); } },
    event: { workspace_hint: 'workspace-1' },
  });

  assert.equal(await deps.marketPriceProvider({}, { symbol: { canonical: 'XAUUSD' } }), undefined);
});

test('legacy simulation flag cannot leak static prices into real broker transport', async () => {
  const deps = await createV1SimulationDependencies({
    env: {
      ...baseEnv(),
      TRADING_V1_SIMULATION: 'true',
      TRADING_EXECUTION_TRANSPORT_MODE: 'real',
      TRADING_V1_SIMULATION_PRICES: JSON.stringify({ XAUUSD: 2500 }),
    },
    supabase: { from() { throw new Error('database should not be used for price fixture test'); } },
    event: { workspace_hint: 'workspace-1' },
  });

  assert.equal(await deps.marketPriceProvider({}, { symbol: { canonical: 'XAUUSD' } }), undefined);
});

test('explicit simulation transport still uses configured simulation price fixtures', async () => {
  const deps = await createV1SimulationDependencies({
    env: {
      ...baseEnv(),
      TRADING_V1_SIMULATION: 'true',
      TRADING_EXECUTION_TRANSPORT_MODE: 'simulation',
      TRADING_V1_SIMULATION_PRICES: JSON.stringify({ XAUUSD: 2500 }),
    },
    supabase: { from() { throw new Error('database should not be used for price fixture test'); } },
    event: { workspace_hint: 'workspace-1' },
  });

  assert.equal(await deps.marketPriceProvider({}, { symbol: { canonical: 'XAUUSD' } }), 2500);
});


test('real transport obtains planning price from broker-authoritative loader', async () => {
  const calls = [];
  const deps = await createV1SimulationDependencies({
    env: { ...baseEnv(), TRADING_EXECUTION_TRANSPORT_MODE: 'real' },
    supabase: { from() { throw new Error('database should not be used for market price test'); } },
    event: { workspace_hint: 'workspace-1' },
    brokerMarketPriceLoader: async (account, intent) => {
      calls.push({ account, intent });
      return 4360.25;
    },
  });

  const account = { id: 'acct-live', platform: 'mt5', provider_mode: 'mt5_connector' };
  const intent = { side: 'SELL', symbol: { canonical: 'XAUUSD' } };
  assert.equal(await deps.marketPriceProvider(account, intent), 4360.25);
  assert.equal(calls.length, 1);
});

test('simulation transport never calls the live broker market-price loader', async () => {
  const deps = await createV1SimulationDependencies({
    env: {
      ...baseEnv(),
      TRADING_EXECUTION_TRANSPORT_MODE: 'simulation',
      TRADING_V1_SIMULATION_PRICES: JSON.stringify({ XAUUSD: 2500 }),
    },
    supabase: { from() { throw new Error('database should not be used for market price test'); } },
    event: { workspace_hint: 'workspace-1' },
    brokerMarketPriceLoader: async () => { throw new Error('live loader must not run in simulation'); },
  });

  assert.equal(await deps.marketPriceProvider({}, { symbol: { canonical: 'XAUUSD' } }), 2500);
});


test('routed cTrader account keeps a freshly loaded broker catalog in memory when cache persistence fails', async () => {
  const account = {
    id: 'acct-ctrader-demo',
    workspace_id: 'workspace-1',
    platform: 'ctrader',
    provider_mode: 'ctrader_oauth',
    environment: 'demo',
    lot_sizing_type: 'fixed',
    lot_value: 0.5,
    is_active: true,
    provider_config: {},
  };
  const supabase = {
    from(table) {
      if (table === 'source_destination_routes') {
        return {
          select() { return this; }, eq() { return this; }, order: async () => ({ data: [{ destination_id: 'dest-1', priority: 1 }], error: null }),
        };
      }
      if (table === 'trading_destinations') {
        return {
          select() { return this; }, eq() { return this; }, in: async () => ({ data: [{ id: 'dest-1', destination_ref: 'acct-ctrader-demo', destination_type: 'broker_account', is_active: true }], error: null }),
        };
      }
      if (table === 'trade_accounts') {
        return {
          select() { return this; },
          eq() { return this; },
          in: async () => ({ data: [account], error: null }),
          update() {
            return {
              eq() { return this; },
              select: async () => ({ data: null, error: { message: 'temporary cache write failure' } }),
            };
          },
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
  const hydratedCatalog = [{ platformSymbol: 'Volatility 75 Index', platformId: 75, tradable: true, minLots: 0.01, maxLots: 100, stepLots: 0.01 }];
  const deps = await createV1SimulationDependencies({
    env: baseEnv(),
    supabase,
    sourceId: 'source-1',
    event: { workspace_hint: 'workspace-1' },
    accountCatalogLoader: async () => ({ catalog: hydratedCatalog, aliases: {} }),
  });

  const [routed] = await deps.accountProvider();
  const instrument = await deps.instrumentProvider(routed, { symbol: { canonical: 'DERIV:VOLATILITY_75', source: 'V75' } });

  assert.equal(instrument.platformSymbol, 'Volatility 75 Index');
  assert.deepEqual(routed.provider_config.symbolCatalog, hydratedCatalog);
});


test('new routed MT5 connector account hydrates its own broker catalog before planning', async () => {
  const account = {
    id: 'acct-mt5-demo',
    workspace_id: 'workspace-1',
    account_id: '50123456',
    platform: 'mt5',
    provider_mode: 'mt5_connector',
    environment: 'demo',
    server_name: 'Broker-Demo',
    lot_sizing_type: 'fixed',
    lot_value: 0.2,
    is_active: true,
    provider_config: {},
  };
  const updates = [];
  const supabase = {
    from(table) {
      if (table === 'source_destination_routes') {
        return {
          select() { return this; }, eq() { return this; }, order: async () => ({ data: [{ destination_id: 'dest-mt5', priority: 1 }], error: null }),
        };
      }
      if (table === 'trading_destinations') {
        return {
          select() { return this; }, eq() { return this; }, in: async () => ({ data: [{ id: 'dest-mt5', destination_ref: 'acct-mt5-demo', destination_type: 'broker_account', is_active: true }], error: null }),
        };
      }
      if (table === 'trade_accounts') {
        return {
          select() { return this; },
          eq() { return this; },
          in: async () => ({ data: [account], error: null }),
          update(value) { updates.push(value); return { eq() { return this; }, select: async () => ({ data: null, error: null }) }; },
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
  const hydratedCatalog = [
    { platformSymbol: 'XAUUSD.r', tradable: true, minLots: 0.01, maxLots: 100, stepLots: 0.01 },
  ];
  const deps = await createV1SimulationDependencies({
    env: baseEnv(),
    supabase,
    sourceId: 'source-1',
    event: { workspace_hint: 'workspace-1' },
    accountCatalogLoader: async (candidate) => {
      assert.equal(candidate.id, 'acct-mt5-demo');
      return { catalog: hydratedCatalog, aliases: {} };
    },
  });

  const [routed] = await deps.accountProvider();
  const instrument = await deps.instrumentProvider(routed, { symbol: { canonical: 'XAUUSD', source: 'Gold' } });

  assert.equal(instrument.platformSymbol, 'XAUUSD.r');
  assert.equal(routed.lot_value, 0.2);
  assert.deepEqual(routed.provider_config.symbolCatalog, [{ ...hydratedCatalog[0], aliases: [] }]);
  assert.equal(updates.length, 1);
});


test('symbol-equivalent planning delegates to broker-authoritative sizing without SL or TP', async () => {
  const calls = [];
  const deps = await createV1SimulationDependencies({
    env: baseEnv(),
    supabase: { from() { throw new Error('database should not be used for broker sizing instrument test'); } },
    event: { workspace_hint: 'workspace-1' },
    brokerSizingLoader: async (account, intent, resolved) => {
      calls.push({ account, intent, resolved });
      return { lots:0.3, referenceMargin:90, expectedMargin:90, marginBudget:90 };
    },
  });
  const account = {
    id:'acct-1', platform:'ctrader', provider_mode:'ctrader_oauth', environment:'demo',
    lot_sizing_type:'symbol_equivalent', lot_value:0.9,
    lot_sizing_config:{referenceSymbol:'GBPUSD',legAllocation:'per_target'},
    provider_config:{symbolCatalog:[{
      platformSymbol:'Volatility 75 Index', platformId:75, tradable:true,
      minLots:0.01,maxLots:100,stepLots:0.01,protocolLotSize:100,
    }]},
  };
  const intent = { side:'BUY', symbol:{canonical:'DERIV:VOLATILITY_75',source:'V75'}, entry:{kind:'MARKET'}, stopLoss:null, takeProfits:[] };
  const instrument = await deps.instrumentProvider(account, intent);
  assert.equal(instrument.symbolEquivalentLots,0.3);
  assert.equal(instrument.brokerSizing.referenceMargin,90);
  assert.equal(calls.length,1);
  assert.equal(calls[0].resolved.platformSymbol,'Volatility 75 Index');
});

test('balance-percent planning delegates to broker-authoritative sizing without SL or TP', async () => {
  const deps = await createV1SimulationDependencies({
    env: baseEnv(),
    supabase: { from() { throw new Error('database should not be used for broker sizing instrument test'); } },
    event: { workspace_hint: 'workspace-1' },
    brokerSizingLoader: async () => ({ lots:0.25, percent:2, accountBalance:10000, marginBudget:200 }),
  });
  const account = {
    id:'acct-1', platform:'ctrader', provider_mode:'ctrader_oauth', environment:'demo',
    lot_sizing_type:'balance_percent', lot_value:1,
    lot_sizing_config:{percent:2,legAllocation:'per_target'},
    provider_config:{symbolCatalog:[{
      platformSymbol:'Volatility 75 Index', platformId:75, tradable:true,
      minLots:0.01,maxLots:100,stepLots:0.01,protocolLotSize:100,
    }]},
  };
  const intent = { side:'SELL', symbol:{canonical:'DERIV:VOLATILITY_75',source:'V75'}, entry:{kind:'MARKET'}, stopLoss:null, takeProfits:[] };
  const instrument = await deps.instrumentProvider(account, intent);
  assert.equal(instrument.balancePercentLots,0.25);
  assert.equal(instrument.brokerSizing.percent,2);
});

test('authoritative runtime resolves prefixed broker routes without dropping MT5 or cTrader accounts', async () => {
 const accounts=['mt5','ctrader'].map(platform=>({...demoFixedAccount({catalog:[{platformSymbol:'XAUUSD'}]}),id:'acct-'+platform,platform,is_active:true,workspace_id:'workspace-1'}));
 const runtime={
 routes:{listActiveBySource:async()=>accounts.map(a=>({source_connection_id:'source-1',destination_id:'dest-'+a.platform,is_active:true,source_feed_id:'feed-1',filters:{}}))},
 sourceFeeds:{findActiveFeed:async()=>({id:'feed-1'})},
 destinations:{listDestinationsByIds:async()=>accounts.map(a=>({id:'dest-'+a.platform,destination_ref:'trade-account:'+a.id,destination_type:'broker_account',is_active:true}))},
 accounts:{listAccounts:async()=>[...accounts,{...accounts[0],id:'unrouted'}]},
 accountFollowers:{listEnabledByParents:async()=>[]}
 };
 const deps=await createV1SimulationDependencies({env:baseEnv(),persistenceRuntime:runtime,sourceId:'source-1',event:{workspace_hint:'workspace-1',source:{external_id:'-1001'},metadata:{native_identity:{chat_id:'-1001'}}},interpretation:{status:'READY',intent:{symbol:{canonical:'XAUUSD'}}}});
 assert.deepEqual((await deps.accountProvider()).map(a=>a.id),['acct-mt5','acct-ctrader']);
});
