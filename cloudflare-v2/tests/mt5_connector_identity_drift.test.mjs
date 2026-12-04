import test from 'node:test';
import assert from 'node:assert/strict';

import { executeMt5ConnectorAction } from '../src/adapters/mt5_connector_executor_v2.js';

function response(body, { ok = true, status = 200 } = {}) {
  return { ok, status, async json() { return body; } };
}

function action() {
  return { type: 'CANCEL_PENDING', brokerOrderId: 'order-1', idempotencyKey: 'event-1:acct-1:cancel' };
}

function deliveryStoreThatMustNotReserve() {
  return {
    async reserve() { throw new Error('delivery must not be reserved when MT5 identity drifts'); },
    async complete() {},
    async fail() {},
  };
}

function baseOptions(fetchFn, deliveryStore = deliveryStoreThatMustNotReserve()) {
  return {
    workspaceId: 'ws-a',
    accountRowId: 'acct-1',
    gatewayUrl: 'https://gateway.example',
    controlSecret: 'control-secret',
    expectedBrokerAccountId: '50123456',
    expectedServerName: 'Broker-Demo',
    expectedEnvironment: 'demo',
    deliveryStore,
    fetchFn,
  };
}

test('MT5 connector execution fails closed before delivery reservation when terminal broker account drifts', async () => {
  let calls = 0;
  const fetchFn = async () => {
    calls += 1;
    return response({
      online: true,
      accountRowId: 'acct-1',
      identity: { accountNumber: '50999999', serverName: 'Broker-Demo', environment: 'demo' },
    });
  };

  await assert.rejects(
    executeMt5ConnectorAction(action(), baseOptions(fetchFn)),
    (error) => error?.code === 'MT5_CONNECTOR_BROKER_IDENTITY_MISMATCH' && error?.failureClass === 'TERMINAL',
  );
  assert.equal(calls, 1);
});

test('MT5 connector execution fails closed before delivery reservation when terminal server or environment drifts', async () => {
  for (const identity of [
    { accountNumber: '50123456', serverName: 'Other-Server', environment: 'demo' },
    { accountNumber: '50123456', serverName: 'Broker-Demo', environment: 'live' },
  ]) {
    let calls = 0;
    const fetchFn = async () => {
      calls += 1;
      return response({ online: true, accountRowId: 'acct-1', identity });
    };

    await assert.rejects(
      executeMt5ConnectorAction(action(), baseOptions(fetchFn)),
      (error) => error?.code === 'MT5_CONNECTOR_BROKER_IDENTITY_MISMATCH' && error?.failureClass === 'TERMINAL',
    );
    assert.equal(calls, 1);
  }
});

test('MT5 connector execution derives demo environment from connector isLive=false identity', async () => {
  let reserveCalls = 0;
  let completeCalls = 0;
  let fetchCalls = 0;
  const deliveryStore = {
    async reserve() { reserveCalls += 1; return { ok: true, duplicate: false }; },
    async complete() { completeCalls += 1; },
    async fail() {},
  };
  const fetchFn = async (_url, options = {}) => {
    fetchCalls += 1;
    if (!options.method || options.method === 'GET') {
      return response({
        online: true,
        accountRowId: 'acct-1',
        identity: { accountNumber: '50123456', serverName: 'Broker-Demo', isLive: false },
      });
    }
    return response({ ok: true, orderId: 'order-1' });
  };

  const result = await executeMt5ConnectorAction(action(), baseOptions(fetchFn, deliveryStore));
  assert.equal(result.duplicate, false);
  assert.equal(result.brokerOrderId, 'order-1');
  assert.equal(fetchCalls, 2);
  assert.equal(reserveCalls, 1);
  assert.equal(completeCalls, 1);
});

test('missing MT5 position is reconciled only for an exact authenticated full-close proof', async () => {
  const proof = { positionId: '123', accountId: '50123456', serverName: 'Broker-Demo',
    environment: 'demo', isLive: false, isOpen: false, initialLots: 0.1, closedLots: 0.1,
    deals: [{ dealId: 'd1', positionId: '123', lots: 0.1 }] };
  for (const snapshot of [proof, { ...proof, accountId: 'other' }, { ...proof, isOpen: true },
    { ...proof, closedLots: 0.05 }, { ...proof, serverName: 'other' }, null]) {
    let commands = 0; let completed = 0; let failures = 0;
    const fetchFn = async (_url, options = {}) => {
      if (!options.method || options.method === 'GET') return response({
        online: true, accountRowId: 'acct-1', identity: { accountNumber: '50123456', serverName: 'Broker-Demo', environment: 'demo' },
      });
      commands++;
      return response({ ok: false, reason: 'position not found: 123' }, { ok: false, status: 409 });
    };
    const opts = { ...baseOptions(fetchFn, {
      async reserve() { return { ok: true }; },
      async complete() { completed++; },
      async fail() { failures++; },
    }), readConfirmedClose: async () => snapshot };
    const run = executeMt5ConnectorAction({ type: 'CLOSE_POSITION', brokerPositionId: '123', lots: 0.1, idempotencyKey: 'close-1' }, opts);
    if (snapshot === proof) {
      assert.equal((await run).reconciledClosed, true);
      assert.equal(completed, 1);
      assert.equal(failures, 0);
    } else {
      await assert.rejects(run, /position not found/);
      assert.equal(completed, 0);
      assert.equal(failures, 1);
    }
    assert.equal(commands, 1);
  }
});
