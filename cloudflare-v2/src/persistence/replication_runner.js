export class ReplicationGapError extends Error {
  constructor(expected, received) {
    super(`Replication sequence gap: expected ${expected}, received ${received}`);
    this.name = 'ReplicationGapError';
    this.expected = expected;
    this.received = received;
  }
}

/** A target failure after a contiguous prefix was applied. Any reported
 * checkpoint is already persisted; never acknowledge the failing event. */
export class ReplicationPageApplyError extends Error {
  constructor(cause, sequence, checkpoint, applied) {
    super(cause instanceof Error ? cause.message : 'Replication apply failed', { cause });
    this.name = 'ReplicationPageApplyError';
    this.sequence = sequence;
    this.checkpoint = checkpoint;
    this.applied = applied;
  }
}

/** Replay one bounded, ordered page. applyEvent must be idempotent. */
export async function replayReplicationPage({
  journal,
  direction,
  authorityEpoch,
  checkpoint,
  limit = 100,
  applyEvent,
  saveCheckpoint,
}) {
  if (!journal || typeof journal.readAfter !== 'function') throw new Error('Replication journal is required');
  if (typeof applyEvent !== 'function' || typeof saveCheckpoint !== 'function') throw new Error('Replication apply and checkpoint functions are required');
  const pageSize = Math.max(1, Math.min(499, Math.trunc(Number(limit) || 100)));
  const fetched = await journal.readAfter({ direction, authorityEpoch, sequence: checkpoint, limit: pageSize + 1 });
  const rows = fetched.slice(0, pageSize);
  let lastSequence = Number(checkpoint) || 0;
  let applied = 0;
  for (const row of rows) {
    const sequence = Number(row.sequence);
    if (sequence !== lastSequence + 1) throw new ReplicationGapError(lastSequence + 1, sequence);
    try {
      await applyEvent(row);
    } catch (error) {
      // Persist only the confirmed contiguous prefix. If this write fails,
      // report no progress and let the next run replay idempotently.
      if (applied) await saveCheckpoint({ direction, authorityEpoch, sequence: lastSequence });
      throw new ReplicationPageApplyError(error, sequence, lastSequence, applied);
    }
    lastSequence = sequence;
    applied += 1;
  }
  // Persist at most one checkpoint per page (including a successful prefix). If checkpointing fails,
  // the whole page replays; target application therefore must be idempotent.
  if (applied) await saveCheckpoint({ direction, authorityEpoch, sequence: lastSequence });
  return { applied, checkpoint: lastSequence, hasMore: fetched.length > pageSize };
}
