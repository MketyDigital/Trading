import {createCompactStandbyRuntime,createCompactReverseRuntime} from './trading_compact_standby_runtime.js';
import {readHistoryRetirement,retiredHistoryExistsSql} from './d1_history_retirement.js';
import { D1ReplicationJournal } from './d1_replication_journal.js';
import { PostgresReplicationJournal } from './postgres_replication_journal.js';
import { replayReplicationPage, ReplicationPageApplyError } from './replication_runner.js';
import { applyTradingReplicationEvent } from './trading_replication_dispatcher.js';
import { createPostgresTradingDatabase } from './postgres_database.js';
import { resolveTradingStorageAuthority, verifyTradingStorageAuthority } from './trading_storage_authority.js';

const CONSUMER = 'trading-passive-replica-v1';

async function readCheckpoint(authority, postgresDatabase, direction) {
  if (authority.kind === 'd1') {
    const row = await authority.binding.prepare(`
      SELECT last_sequence AS lastSequence FROM trading_replication_checkpoints
      WHERE consumer = ? AND direction = ? AND authority_epoch = ?
    `).bind(CONSUMER, direction, authority.authorityEpoch).first();
    return Number(row?.lastSequence || 0);
  }
  const result = await postgresDatabase.query(`
    SELECT last_sequence AS "lastSequence" FROM trading_storage.replication_checkpoints
    WHERE consumer = $1 AND direction = $2 AND authority_epoch = $3
  `, [CONSUMER, direction, authority.authorityEpoch]);
  return Number(result.rows?.[0]?.lastSequence || 0);
}

async function saveCheckpoint(authority, postgresDatabase, { direction, authorityEpoch, sequence }) {
  if (authority.kind === 'd1') {
    const result = await authority.binding.prepare(`
      INSERT INTO trading_replication_checkpoints (consumer, direction, authority_epoch, last_sequence, updated_at)
      SELECT ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM trading_storage_control
        WHERE singleton_id = 1 AND active_authority = 'd1' AND authority_epoch = ? AND writes_fenced = 0
      )
      AND NOT (${retiredHistoryExistsSql(authorityEpoch)})
      ON CONFLICT (consumer, direction, authority_epoch) DO UPDATE SET
        last_sequence = MAX(last_sequence, excluded.last_sequence), updated_at = excluded.updated_at
    `).bind(CONSUMER, direction, authorityEpoch, sequence, new Date().toISOString(), authorityEpoch).run();
    if (Number(result?.meta?.changes || 0) !== 1) throw new Error('Replication checkpoint rejected by D1 authority fence');
    return;
  }
  await postgresDatabase.transaction(async query => {
    const result = await query(`
      SELECT active_authority, authority_epoch, writes_fenced
      FROM trading_storage.authority_control WHERE singleton_id = 1 FOR SHARE
    `);
    const row = result.rows?.[0];
    if (!row || row.active_authority !== 'postgres' || Number(row.authority_epoch) !== Number(authorityEpoch) || row.writes_fenced !== false) {
      throw new Error('Replication checkpoint rejected by PostgreSQL authority fence');
    }
    await query(`
      INSERT INTO trading_storage.replication_checkpoints (consumer, direction, authority_epoch, last_sequence, updated_at)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (consumer, direction, authority_epoch) DO UPDATE SET
        last_sequence = GREATEST(trading_storage.replication_checkpoints.last_sequence, EXCLUDED.last_sequence),
        updated_at = EXCLUDED.updated_at
    `, [CONSUMER, direction, authorityEpoch, sequence, new Date().toISOString()]);
  });
}

// PostgreSQL SQLSTATEs commonly start with digits (e.g. 23503).
// Persist only bounded, fixed-format classifications; never raw provider
// messages, constraints, credentials, customer IDs or payloads.
export function safeReplicationErrorCode(error) {
  const code = String(error?.code || '');
  if (code === '08006') {
    // Classify only fixed known causes. Never persist server message/detail,
    // which may contain a hostname, role, connection string or credentials.
    const cause = [error?.message,error?.detail,error?.cause?.message].map(x=>String(x||'')).join(' ').toLowerCase();
    const reason = [
      [/connection[_ -]refused|econnrefused/,'REFUSED'],
      [/password authentication|authentication failed|no pg_hba|invalid password/,'AUTH'],
      [/access denied|unauthorized|forbidden|\b403\b/,'ACCESS'],
      [/certificate|\btls\b|\bssl\b|handshake/,'TLS'],
      [/failed to acquire a connection from the pool|pool exhausted|too many connections/,'POOL'],
      [/timed? ?out|timeout|etimedout/,'TIMEOUT'],
      [/enotfound|eai_again|name resolution|could not resolve|could not translate host/,'DNS'],
      [/connection terminated|server closed|connection reset|econnreset/,'LOST'],
      [/unreachable|no route to host/,'UNREACHABLE'],
    ].find(([pattern])=>pattern.test(cause))?.[1];
    return reason?'PG_SQLSTATE_08006_'+reason:'PG_SQLSTATE_08006';
  }
  if (/^[0-9A-Z]{5}$/.test(code)) return 'PG_SQLSTATE_' + code;
  if (['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND','EHOSTUNREACH','EPIPE'].includes(code)) return code;
  if (error?.name === 'ReplicationGapError') return 'REPLICATION_SEQUENCE_GAP';
  const message = String(error?.message || '');
  if (message.startsWith('Unsupported trading replication entity:')) return 'REPLICATION_ENTITY_UNSUPPORTED';
  if (message.includes('Passive PostgreSQL replica rejected stale or mismatched authority epoch')) return 'REPLICATION_TARGET_AUTHORITY_MISMATCH';
  if (message.startsWith('Passive PostgreSQL replica could not update') || message === 'Passive PostgreSQL replica rejected broker observation') return 'REPLICATION_TARGET_ROW_MISSING';
  if (message.startsWith('Invalid ') || message.startsWith('Unsupported ')) return 'REPLICATION_PAYLOAD_INVALID';
  return 'REPLICATION_APPLY_FAILED';
}

async function readSourceSequence(authority, postgresDatabase, direction) {
  if (authority.kind === 'd1') {
    const row = await authority.binding.prepare(`SELECT COALESCE(MAX(sequence), 0) AS sequence FROM trading_replication_journal WHERE direction = ? AND authority_epoch = ?`).bind(direction, authority.authorityEpoch).first();
    return Number(row?.sequence || 0);
  }
  const result = await postgresDatabase.query(`SELECT COALESCE(MAX(sequence), 0) AS sequence FROM trading_storage.replication_journal WHERE direction = $1 AND authority_epoch = $2`, [direction, authority.authorityEpoch]);
  return Number(result.rows?.[0]?.sequence || 0);
}

async function recordReplicationHealth(authority, postgresDatabase, { direction, sourceSequence, appliedSequence, errorCode = null }) {
  const timestamp = new Date().toISOString();
  if (authority.kind === 'd1') {
    const result = await authority.binding.prepare(`
      INSERT INTO trading_replication_health(consumer,direction,authority_epoch,source_sequence,applied_sequence,last_success_at,last_error_at,last_error_code,updated_at)
      SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=? AND writes_fenced=0)
      AND NOT (${retiredHistoryExistsSql(authority.authorityEpoch)})
      ON CONFLICT(consumer,direction,authority_epoch) DO UPDATE SET source_sequence=excluded.source_sequence,
        applied_sequence=excluded.applied_sequence,last_success_at=COALESCE(excluded.last_success_at,trading_replication_health.last_success_at),
        last_error_at=COALESCE(excluded.last_error_at,trading_replication_health.last_error_at),last_error_code=excluded.last_error_code,updated_at=excluded.updated_at
      WHERE trading_replication_health.source_sequence != excluded.source_sequence
         OR trading_replication_health.applied_sequence != excluded.applied_sequence
         OR COALESCE(trading_replication_health.last_error_code, '') != COALESCE(excluded.last_error_code, '')
    `).bind(CONSUMER,direction,authority.authorityEpoch,sourceSequence,appliedSequence,errorCode?null:timestamp,errorCode?timestamp:null,errorCode,timestamp,authority.authorityEpoch).run();
    // A zero-change upsert is the healthy idle case: the source and applied
    // sequences (and error state) are unchanged, so avoid rewriting the same
    // health row every minute. A one-change result covers the initial insert
    // and real progress/error transitions.
    if (![0, 1].includes(Number(result?.meta?.changes || 0))) throw new Error('Replication health write rejected by D1 authority fence');
    return;
  }
  await postgresDatabase.transaction(async query => {
    const control = await query(`SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage.authority_control WHERE singleton_id=1 FOR SHARE`);
    const row=control.rows?.[0];
    if(!row||row.active_authority!=='postgres'||Number(row.authority_epoch)!==Number(authority.authorityEpoch)||row.writes_fenced!==false)throw new Error('Replication health write rejected by PostgreSQL authority fence');
    await query(`INSERT INTO trading_storage.replication_health(consumer,direction,authority_epoch,source_sequence,applied_sequence,last_success_at,last_error_at,last_error_code,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(consumer,direction,authority_epoch) DO UPDATE SET source_sequence=EXCLUDED.source_sequence,applied_sequence=EXCLUDED.applied_sequence,last_success_at=COALESCE(EXCLUDED.last_success_at,trading_storage.replication_health.last_success_at),last_error_at=COALESCE(EXCLUDED.last_error_at,trading_storage.replication_health.last_error_at),last_error_code=EXCLUDED.last_error_code,updated_at=EXCLUDED.updated_at WHERE trading_storage.replication_health.source_sequence <> EXCLUDED.source_sequence OR trading_storage.replication_health.applied_sequence <> EXCLUDED.applied_sequence OR COALESCE(trading_storage.replication_health.last_error_code, '') <> COALESCE(EXCLUDED.last_error_code, '')`,[CONSUMER,direction,authority.authorityEpoch,sourceSequence,appliedSequence,errorCode?null:timestamp,errorCode?timestamp:null,errorCode,timestamp]);
  });
}

async function quarantineReplicationEvent(authority, postgresDatabase, direction, event, error) {
  const errorCode=safeReplicationErrorCode(error);const timestamp=new Date().toISOString();
  if(authority.kind==='d1'){
    const result=await authority.binding.prepare(`INSERT INTO trading_replication_quarantine(consumer,direction,authority_epoch,sequence,entity_type,entity_id,error_code,first_seen_at,last_seen_at,attempts) SELECT ?,?,?,?,?,?,?,?,?,1 WHERE EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=? AND writes_fenced=0) ON CONFLICT(consumer,direction,authority_epoch,sequence) DO UPDATE SET last_seen_at=excluded.last_seen_at,attempts=trading_replication_quarantine.attempts+1,error_code=excluded.error_code`).bind(CONSUMER,direction,authority.authorityEpoch,event.sequence,String(event.entityType||'unknown').slice(0,120),String(event.entityId||'unknown').slice(0,200),errorCode,timestamp,timestamp,authority.authorityEpoch).run();
    if(Number(result?.meta?.changes||0)!==1)throw new Error('Replication quarantine write rejected by D1 authority fence');return;
  }
  await postgresDatabase.transaction(async query=>{const c=await query(`SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage.authority_control WHERE singleton_id=1 FOR SHARE`);const row=c.rows?.[0];if(!row||row.active_authority!=='postgres'||Number(row.authority_epoch)!==Number(authority.authorityEpoch)||row.writes_fenced!==false)throw new Error('Replication quarantine write rejected by PostgreSQL authority fence');await query(`INSERT INTO trading_storage.replication_quarantine(consumer,direction,authority_epoch,sequence,entity_type,entity_id,error_code,first_seen_at,last_seen_at,attempts) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8,1) ON CONFLICT(consumer,direction,authority_epoch,sequence) DO UPDATE SET last_seen_at=EXCLUDED.last_seen_at,attempts=trading_storage.replication_quarantine.attempts+1,error_code=EXCLUDED.error_code`,[CONSUMER,direction,authority.authorityEpoch,event.sequence,String(event.entityType||'unknown').slice(0,120),String(event.entityId||'unknown').slice(0,200),errorCode,timestamp]);});
}

/** Build a bounded one-way replay runtime for the selected authority and its passive replica. */
export async function createTradingReplicationRuntime(env = {}, {
  postgresDatabase: suppliedPostgresDatabase = null,
  ClientClass,
  pageSize = 100,
  maxPages = 5,
} = {}) {
  const authority = resolveTradingStorageAuthority(env);
  if (!env.DB || typeof env.DB.prepare !== 'function') throw new Error('D1 binding DB is required for passive replication');
  if(authority.kind==='postgres'&&env.TRADING_COMPACT_STANDBY_ENABLED==='true')return createCompactReverseRuntime(env,{authority,postgresDatabase:suppliedPostgresDatabase,ClientClass});
  const retirement=await readHistoryRetirement(env.DB,authority.authorityEpoch);
  if(retirement){
    if(authority.kind==='d1'&&env.TRADING_COMPACT_STANDBY_ENABLED==='true')return createCompactStandbyRuntime(env,{authority,postgresDatabase:suppliedPostgresDatabase,ClientClass});
    if(authority.kind!=='d1')throw Error('Retired history requires a verified new PostgreSQL baseline');
    return {async run(){await verifyTradingStorageAuthority(authority);return {authority:'d1',direction:'d1_to_postgres',ok:true,skipped:true,reason:'PASSIVE_REBASELINE_REQUIRED',retiredThrough:Number(retirement.retiredThrough)};},async close(){}};
  }
  if (!env.TRADING_PG || typeof env.TRADING_PG.connectionString !== 'string' || !env.TRADING_PG.connectionString.trim()) {
    throw new Error('TRADING_PG Hyperdrive binding is required for passive replication');
  }

  const postgresDatabase = suppliedPostgresDatabase || await createPostgresTradingDatabase(env.TRADING_PG, { ClientClass, lazy: authority.kind === 'd1' });
  const ownsPostgresDatabase = !suppliedPostgresDatabase;
  const sourceJournal = authority.kind === 'd1'
    ? new D1ReplicationJournal(env.DB)
    : new PostgresReplicationJournal(postgresDatabase);
  const passiveAuthority = authority.kind === 'd1'
    ? Object.freeze({ kind: 'postgres', authorityEpoch: authority.authorityEpoch })
    : Object.freeze({ kind: 'd1', binding: env.DB, authorityEpoch: authority.authorityEpoch });
  const direction = authority.kind === 'd1' ? 'd1_to_postgres' : 'postgres_to_d1';

  return {
    async run() {
      await verifyTradingStorageAuthority(authority, { postgresDatabase });
      if(authority.kind==='d1'){
        const retired=await readHistoryRetirement(env.DB,authority.authorityEpoch);
        if(retired)return {authority:'d1',direction:'d1_to_postgres',ok:true,skipped:true,reason:'PASSIVE_REBASELINE_REQUIRED',retiredThrough:Number(retired.retiredThrough)};
      }
      let checkpoint = await readCheckpoint(authority, postgresDatabase, direction);
      let pages = 0;
      let applied = 0;
      let hasMore = true;
      let blocked = null;
      while (hasMore && pages < Math.max(1, Math.min(20, Math.trunc(Number(maxPages) || 5)))) {
        let result;
        try {
          result = await replayReplicationPage({
            journal: sourceJournal,
            direction,
            authorityEpoch: authority.authorityEpoch,
            checkpoint,
            limit: pageSize,
            applyEvent: async event => {
              try { await applyTradingReplicationEvent(event, { targetAuthority: passiveAuthority, postgresDatabase }); }
              catch (error) { await quarantineReplicationEvent(authority, postgresDatabase, direction, event, error); throw error; }
            },
            saveCheckpoint: value => saveCheckpoint(authority, postgresDatabase, value),
          });
        } catch (error) {
          if (error instanceof ReplicationPageApplyError) {
            checkpoint = error.checkpoint;
            applied += error.applied;
            blocked = { sequence: error.sequence, errorCode: safeReplicationErrorCode(error.cause) };
          } else {
            blocked = { sequence: Number(error?.received || checkpoint + 1), errorCode: safeReplicationErrorCode(error) };
          }
          break;
        }
        pages += 1;
        applied += result.applied;
        checkpoint = result.checkpoint;
        hasMore = result.hasMore;
        if (result.applied === 0) break;
      }
      const sourceSequence = await readSourceSequence(authority, postgresDatabase, direction);
      await recordReplicationHealth(authority, postgresDatabase, { direction, sourceSequence, appliedSequence: checkpoint, errorCode: blocked?.errorCode || null });
      if (blocked) console.error('Trading replication blocked at sequence', { direction, authorityEpoch: authority.authorityEpoch, ...blocked });
      return { authority: authority.kind, direction, checkpoint, pages, applied, hasMore, lag: Math.max(0, sourceSequence-checkpoint), ...(blocked ? { ok: false, blocked } : { ok: true }) };
    },
    async close() { if (ownsPostgresDatabase) await postgresDatabase.close(); },
  };
}
