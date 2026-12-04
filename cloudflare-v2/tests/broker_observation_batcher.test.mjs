import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrokerObservationBatcher } from '../src/execution/broker_observation_batcher.js';

const item = (workspaceId, groupId) => ({ candidate: { workspaceId, groupId }, status: 'NO_CHANGE' });

test('coalesces concurrent observations by workspace without losing individual outcomes', async () => {
  const calls = [];
  const record = createBrokerObservationBatcher({
    sendSingle: async input => { calls.push(['single', input.candidate.workspaceId]); return { outcome: 'APPLIED' }; },
    sendBatch: async (workspace, inputs) => { calls.push(['batch', workspace, inputs.map(x => x.candidate.groupId)]); return inputs.map((_, i) => ({ outcome: i ? 'STALE' : 'APPLIED' })); },
  });
  const results = await Promise.all([record(item('a', '1')), record(item('b', '2')), record(item('a', '3'))]);
  assert.deepEqual(results.map(x => x.outcome), ['APPLIED', 'APPLIED', 'STALE']);
  assert.deepEqual(calls.sort((a,b) => a[1].localeCompare(b[1])), [['batch','a',['1','3']],['single','b']]);
});

test('bounds batches and does not resend after an ambiguous transport failure', async () => {
  const sizes = [];
  const record = createBrokerObservationBatcher({
    sendSingle: async () => { throw new Error('unexpected single'); },
    sendBatch: async (_workspace, inputs) => { sizes.push(inputs.length); throw new Error('transport failed'); },
    maxBatchSize: 2,
  });
  const results = await Promise.allSettled(Array.from({ length: 4 }, (_, i) => record(item('a', String(i)))));
  assert.deepEqual(sizes, [2,2]);
  assert.ok(results.every(x => x.status === 'rejected'));
});
