/** Coalesce concurrent, awaited observations from one scheduled scan.
 * Each caller waits for its own result before continuing to management.
 * Do not retry an ambiguous batch failure; the normal recovery scan owns retries.
 */
export function createBrokerObservationBatcher({ sendSingle, sendBatch, maxBatchSize = 10, delayMs = 5 } = {}) {
  if (typeof sendSingle !== 'function' || typeof sendBatch !== 'function') throw new TypeError('observation transports required');
  const limit = Math.max(2, Math.min(50, Math.trunc(Number(maxBatchSize) || 10)));
  const pending = new Map();
  async function flush(workspaceId, queue) {
    if (pending.get(workspaceId) === queue) pending.delete(workspaceId);
    for (let offset = 0; offset < queue.items.length; offset += limit) {
      const chunk = queue.items.slice(offset, offset + limit);
      try {
        const inputs = chunk.map(entry => entry.input);
        const results = inputs.length === 1 ? [await sendSingle(inputs[0])] : await sendBatch(workspaceId, inputs);
        if (!Array.isArray(results) || results.length !== chunk.length) throw new Error('BROKER_OBSERVATION_BATCH_INVALID_RESPONSE');
        for (let index = 0; index < chunk.length; index++) chunk[index].resolve(results[index]);
      } catch (error) {
        for (const entry of chunk) entry.reject(error);
      }
    }
  }
  return function record(input) {
    const workspaceId = String(input?.candidate?.workspaceId || '').trim();
    if (!workspaceId) return Promise.reject(new Error('BROKER_OBSERVATION_WORKSPACE_REQUIRED'));
    let queue = pending.get(workspaceId);
    if (!queue) {
      queue = { items: [] };
      pending.set(workspaceId, queue);
      setTimeout(() => { void flush(workspaceId, queue); }, Math.max(0, Math.min(10, Number(delayMs) || 0)));
    }
    return new Promise((resolve, reject) => queue.items.push({ input, resolve, reject }));
  };
}
