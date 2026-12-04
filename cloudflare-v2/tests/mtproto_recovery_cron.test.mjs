import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createTradingV1Entrypoint } from '../src/v1_entry.js';

const RECOVERY_CRON = '* * * * *';
const LEGACY_CRON = '*/15 * * * *';

test('one-minute cron runs MTProto, orphan signals, destination retry, state binding repair, pending lifecycle, and broker TP protection independently', async () => {
  let mtprotoCalls = 0;
  let destinationCalls = 0;
  let bindingRepairCalls = 0;
  let orphanRecoveryCalls = 0;
  let legacyCalls = 0;
  const entry = createTradingV1Entrypoint({
    legacy: {
      fetch: async () => new Response('ok'),
      scheduled: async () => { legacyCalls += 1; },
    },
    recoveryRuntime: async () => { mtprotoCalls += 1; return { checked: 1 }; },
    destinationRetryRuntime: async () => { destinationCalls += 1; return { status: 'BROKER_EXECUTION_DISABLED' }; },
    bindingRepairRuntime: async () => { bindingRepairCalls += 1; return { scanned: 1, repaired: 1, failed: 0 }; },
    orphanSignalRecoveryRuntime: async () => { orphanRecoveryCalls += 1; return { enqueued: 1 }; },
    brokerTpProtectionRuntime: async () => ({ status: 'ok' }),
  });

  const result = await entry.scheduled({ cron: RECOVERY_CRON }, {
    TRADING_ACCESS_ENABLED: 'false',
    BROKER_EXECUTION_ENABLED: 'false',
  }, {});

  assert.deepEqual(result, {
    mtprotoRecovery: 'fulfilled',
    orphanSignalRecovery: 'fulfilled',
    destinationRetryRecovery: 'fulfilled',
    bindingRepairRecovery: 'fulfilled',
    pendingOrderLifecycle: 'fulfilled',
    brokerTpProtection: 'fulfilled',
  });
  assert.equal(mtprotoCalls, 1);
  assert.equal(destinationCalls, 1);
  assert.equal(bindingRepairCalls, 1);
  assert.equal(orphanRecoveryCalls, 1);
  assert.equal(legacyCalls, 0);
});

test('one recovery failure cannot prevent sibling one-minute recovery runtimes', async () => {
  let destinationCalls = 0;
  let bindingRepairCalls = 0;
  const entry = createTradingV1Entrypoint({
    legacy: { fetch: async () => new Response('ok') },
    recoveryRuntime: async () => { throw new Error('mtproto failure'); },
    orphanSignalRecoveryRuntime: async () => ({ enqueued: 1 }),
    destinationRetryRuntime: async () => { destinationCalls += 1; return { status: 'COMPLETED' }; },
    bindingRepairRuntime: async () => { bindingRepairCalls += 1; return { repaired: 1 }; },
    brokerTpProtectionRuntime: async () => ({ status: 'ok' }),
  });

  const result = await entry.scheduled({ cron: RECOVERY_CRON }, {}, {});
  assert.equal(destinationCalls, 1);
  assert.equal(bindingRepairCalls, 1);
  assert.deepEqual(result, {
    mtprotoRecovery: 'rejected',
    orphanSignalRecovery: 'fulfilled',
    destinationRetryRecovery: 'fulfilled',
    bindingRepairRecovery: 'fulfilled',
    pendingOrderLifecycle: 'fulfilled',
    brokerTpProtection: 'fulfilled',
  });
});

test('state binding repair failure cannot prevent MTProto or destination retry recovery', async () => {
  let mtprotoCalls = 0;
  let destinationCalls = 0;
  const entry = createTradingV1Entrypoint({
    legacy: { fetch: async () => new Response('ok') },
    recoveryRuntime: async () => { mtprotoCalls += 1; return { checked: 1 }; },
    orphanSignalRecoveryRuntime: async () => ({ enqueued: 1 }),
    destinationRetryRuntime: async () => { destinationCalls += 1; return { status: 'COMPLETED' }; },
    bindingRepairRuntime: async () => { throw new Error('state unavailable'); },
    brokerTpProtectionRuntime: async () => ({ status: 'ok' }),
  });

  const result = await entry.scheduled({ cron: RECOVERY_CRON }, {}, {});
  assert.equal(mtprotoCalls, 1);
  assert.equal(destinationCalls, 1);
  assert.deepEqual(result, {
    mtprotoRecovery: 'fulfilled',
    orphanSignalRecovery: 'fulfilled',
    destinationRetryRecovery: 'fulfilled',
    bindingRepairRecovery: 'rejected',
    pendingOrderLifecycle: 'fulfilled',
    brokerTpProtection: 'fulfilled',
  });
});

test('existing 15-minute cron stays delegated to legacy scheduler and does not run recovery runtimes', async () => {
  let mtprotoCalls = 0;
  let destinationCalls = 0;
  let bindingRepairCalls = 0;
  let legacyCalls = 0;
  const entry = createTradingV1Entrypoint({
    legacy: {
      fetch: async () => new Response('ok'),
      scheduled: async () => { legacyCalls += 1; return 'legacy-result'; },
    },
    recoveryRuntime: async () => { mtprotoCalls += 1; },
    destinationRetryRuntime: async () => { destinationCalls += 1; },
    bindingRepairRuntime: async () => { bindingRepairCalls += 1; },
  });

  const result = await entry.scheduled({ cron: LEGACY_CRON }, {}, {});

  assert.equal(result, 'legacy-result');
  assert.equal(legacyCalls, 1);
  assert.equal(mtprotoCalls, 0);
  assert.equal(destinationCalls, 0);
  assert.equal(bindingRepairCalls, 0);
});

test('wrangler registers both exact cron expressions', async () => {
  const wrangler = await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8');
  assert.match(wrangler, /crons\s*=\s*\[[^\]]*"\*\/15 \* \* \* \*"[^\]]*"\* \* \* \* \*"[^\]]*\]/s);
});


test('overlapping 15-minute VIP cron skips replication already run by the one-minute cron', async () => {
  let replicationRuntimeCreations = 0;
  const entry = createTradingV1Entrypoint({
    persistenceRuntimeFactory: async () => ({
      legacyWorkspaces: { listBotEnabled: async () => [] },
      async close() {},
    }),
    persistenceRuntimeEnabled: () => true,
    replicationRuntimeFactory: async () => {
      replicationRuntimeCreations += 1;
      return { run: async () => ({ ok: true }), async close() {} };
    },
  });

  const result = await entry.scheduled({ cron: LEGACY_CRON }, {}, {});

  assert.equal(replicationRuntimeCreations, 0);
  assert.deepEqual(result.replication, { ok: true, skipped: true });
  assert.deepEqual(result.vipLifecycle, { ok: true, processedWorkspaces: 0 });
});

test('broker activity maintenance cron runs only replication and the state repair scan', async () => {
  let repairs = 0; let replications = 0;
  const unexpected = async () => { throw new Error('ordinary trading scheduler must not run in drained maintenance'); };
  const entry = createTradingV1Entrypoint({
    legacy: { fetch: unexpected, scheduled: unexpected },
    persistenceRuntimeFactory: async () => ({ async close() {} }),
    persistenceRuntimeEnabled: () => true,
    replicationRuntimeFactory: async () => ({ async run() { replications++; return { ok: true }; }, async close() {} }),
    recoveryRuntime: unexpected, orphanSignalRecoveryRuntime: unexpected,
    destinationRetryRuntime: unexpected, bindingRepairRuntime: unexpected,
    brokerTpProtectionRuntime: async () => { repairs++; return { status: 'ok', reconciled: 1 }; },
  });
  const env = { BROKER_ACTIVITY_RECONCILIATION_MODE: 'maintenance', BROKER_ACTIVITY_RECONCILIATION_DRAINED: 'true' };
  assert.equal((await entry.scheduled({ cron: RECOVERY_CRON }, { ...env, BROKER_ACTIVITY_RECONCILIATION_DRAINED: 'false' }, {})).reason, 'MAINTENANCE_RECONCILIATION_NOT_READY');
  assert.equal(repairs, 0);
  const result = await entry.scheduled({ cron: RECOVERY_CRON }, env, {});
  assert.equal(result.skippedOtherScheduledWork, true);
  assert.equal(result.brokerTpProtection.reconciled, 1);
  assert.equal(repairs, 1);
  assert.equal(replications, 1);
  assert.equal((await entry.scheduled({ cron: LEGACY_CRON }, env, {})).reason, 'BROKER_REPAIR_MAINTENANCE');
  assert.equal(repairs, 1);
});
