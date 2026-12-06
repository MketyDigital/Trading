import { groupToPersistenceRows, persistenceRowsToGroup } from './trade_state_mapping.js';
import { verifyTradingStorageAuthority } from './trading_storage_authority.js';
import { prepareD1ReplicationAppendStatements } from './d1_replication_journal.js';
import { appendPostgresReplicationEventInTransaction } from './postgres_replication_journal.js';

const D1_JSON_COLUMNS = new Set(['entry', 'risk_plan', 'policy_snapshot', 'source_event_ids', 'broker_deal_ids']);
const ACTIVE_STATUSES = ['OPEN', 'PLANNED', 'PENDING'];
const PG_JSON_COLUMNS = new Set(['entry','risk_plan','policy_snapshot','broker_deal_ids']);
const ACTIVE_LEG_COLUMNS = [
  'id', 'workspace_id', 'position_group_id', 'runtime_leg_id', 'target_index', 'logical_target_index', 'lots',
  'requested_lots', 'executed_lots', 'remaining_lots', 'stop_loss', 'take_profit', 'status', 'broker_position_id',
  'broker_order_id', 'broker_deal_id', 'broker_deal_ids', 'fill_price', 'volume_step_lots', 'minimum_lots',
  'action_type', 'failure_code', 'parent_leg_id', 'lifecycle_role', 'lifecycle_tracking_enabled',
  'originating_order_id', 'last_broker_observed_at', 'last_broker_source_version', 'last_broker_status',
  'last_broker_snapshot_fingerprint', 'opened_at', 'closed_at', 'created_at', 'updated_at',
];

const REPAIR_GROUP_COLUMNS = ['id','workspace_id','trade_account_id','source_event_id','correlation_key','canonical_symbol','side','order_type','entry','stop_loss','status','risk_plan','policy_snapshot','created_at','updated_at','source_instance_id','source_event_ids','thread_id','incomplete','position_mode','runtime_group_id'];
const jsonColumns = (columns, alias) => columns.map(c=>`'${c}',${alias}.${c}`).join(',');
const d1RepairVersionSql = `json_object('group',json_object(${jsonColumns(REPAIR_GROUP_COLUMNS,'g')}),'legs',json(COALESCE((SELECT json_group_array(json(row_json)) FROM (SELECT json_object(${jsonColumns(ACTIVE_LEG_COLUMNS,'l')}) AS row_json FROM position_legs l WHERE l.position_group_id=g.id ORDER BY l.id)), '[]')))`;
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])]));
  return value;
}
function pgRepairVersion(groupRow, legs) { return JSON.stringify(canonical({group:groupRow,legs})); }

function encodeD1Row(row) {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => {
    if (D1_JSON_COLUMNS.has(key) && value !== null) return [key, JSON.stringify(value)];
    if (typeof value === 'boolean') return [key, value ? 1 : 0];
    return [key, value];
  }));
}

function decodeD1Row(row) {
  if (!row) return null;
  const decoded = { ...row };
  for (const key of D1_JSON_COLUMNS) {
    if (typeof decoded[key] === 'string') {
      try { decoded[key] = JSON.parse(decoded[key]); } catch { decoded[key] = key === 'source_event_ids' || key === 'broker_deal_ids' ? [] : {}; }
    }
  }
  return decoded;
}

function placeholders(count, offset = 1) {
  return Array.from({ length: count }, (_, index) => `$${index + offset}`);
}

function d1UpsertStatement(binding, table, row, { id, conflict, guardValues, terminalGuard }) {
  const encoded = encodeD1Row(row);
  const columns = Object.keys(encoded);
  const values = columns.map(key => encoded[key]);
  const allColumns = ['id', ...columns];
  const updates = columns.filter(column => !conflict.includes(column)).map(column => `${column} = excluded.${column}`);
  const guard = `EXISTS (SELECT 1 FROM trading_storage_control WHERE singleton_id = 1 AND active_authority = 'd1' AND authority_epoch = ? AND writes_fenced = 0)`;
  const sql = `INSERT INTO ${table} (${allColumns.join(', ')}) SELECT ?, ${columns.map(() => '?').join(', ')} WHERE ${guard} AND (${terminalGuard.sql}) ON CONFLICT(${conflict.join(', ')}) DO UPDATE SET ${updates.join(', ')}`;
  return binding.prepare(sql).bind(id, ...values, ...guardValues, ...terminalGuard.values);
}

function d1LegUpsertStatement(binding, row, id, group, epoch, terminalGuard) {
  const encoded = encodeD1Row(row);
  const columns = Object.keys(encoded);
  const updates = columns.filter(column => !['workspace_id', 'runtime_leg_id'].includes(column)).map(column => `${column} = excluded.${column}`);
  const sql = `INSERT INTO position_legs (id, position_group_id, ${columns.join(', ')})
    SELECT ?, (SELECT id FROM position_groups WHERE workspace_id = ? AND runtime_group_id = ?), ${columns.map(() => '?').join(', ')}
    WHERE EXISTS (SELECT 1 FROM trading_storage_control WHERE singleton_id = 1 AND active_authority = 'd1' AND authority_epoch = ? AND writes_fenced = 0)
      AND (${terminalGuard.sql})
    ON CONFLICT(position_group_id, runtime_leg_id) DO UPDATE SET ${updates.join(', ')}`;
  return binding.prepare(sql).bind(id, group.workspace_id, group.runtime_group_id, ...columns.map(key => encoded[key]), epoch, ...terminalGuard.values);
}

// Guard at the authoritative database too: a DO cache may be missing or
// stale. The same predicate protects every D1 statement in its atomic batch.
function d1TerminalGuard(rows) {
  return {
    sql: `NOT EXISTS (
      SELECT 1 FROM position_legs l JOIN position_groups g ON g.id=l.position_group_id
      WHERE g.workspace_id=? AND g.runtime_group_id=?
        AND ((l.status='CLOSED' AND l.last_broker_status='CLOSURE_RECONCILED') OR substr(COALESCE(l.failure_code,''),1,14)='OWNER_RETIRED:')
        AND NOT EXISTS (
          SELECT 1 FROM json_each(?) incoming
          WHERE json_extract(incoming.value,'$.runtime_leg_id')=l.runtime_leg_id
            AND json_extract(incoming.value,'$.status')=l.status
            AND json_extract(incoming.value,'$.last_broker_status') IS l.last_broker_status
            AND json_extract(incoming.value,'$.failure_code') IS l.failure_code
            AND json_extract(incoming.value,'$.broker_position_id') IS l.broker_position_id
            AND json_extract(incoming.value,'$.broker_order_id') IS l.broker_order_id
            AND json_extract(incoming.value,'$.originating_order_id') IS l.originating_order_id
            AND CAST(json_extract(incoming.value,'$.lots') AS REAL)=0
            AND CAST(json_extract(incoming.value,'$.remaining_lots') AS REAL)=0
            AND json_extract(incoming.value,'$.last_broker_observed_at') IS l.last_broker_observed_at
            AND json_extract(incoming.value,'$.closed_at') IS l.closed_at
            AND json_extract(incoming.value,'$.last_broker_source_version') IS l.last_broker_source_version
            AND json(json_extract(incoming.value,'$.broker_deal_ids'))=json(l.broker_deal_ids)
        )
    )`,
    values: [rows.group.workspace_id, rows.group.runtime_group_id, JSON.stringify(rows.legs)],
  };
}

async function assertPostgresTerminalGuard(query, groupId, legs) {
  // The group upsert already acquired its row lock in this transaction.
  // An error rolls back the group update before any sibling leg is changed.
  const result = await query(`SELECT runtime_leg_id, status, failure_code, broker_order_id, originating_order_id, last_broker_status, broker_position_id, last_broker_observed_at,
    closed_at,last_broker_source_version,broker_deal_ids
    FROM trading_storage.position_legs WHERE position_group_id=$1 AND ((status='CLOSED' AND last_broker_status='CLOSURE_RECONCILED') OR substr(COALESCE(failure_code,''),1,14)='OWNER_RETIRED:') FOR UPDATE`, [groupId]);
  const stamp = v => v == null ? null : new Date(v).getTime();
  for (const old of result.rows || []) {
    const leg = legs.find(item => String(item.runtime_leg_id) === String(old.runtime_leg_id));
    if (!leg || leg.status !== (old.status??'CLOSED') || (leg.last_broker_status??null) !== (Object.hasOwn(old,'last_broker_status')?old.last_broker_status:'CLOSURE_RECONCILED')
      || (leg.failure_code??null)!==(old.failure_code??null)
      || String(leg.broker_order_id??'')!==String(old.broker_order_id??'')
      || String(leg.originating_order_id??'')!==String(old.originating_order_id??'')
      || String(leg.broker_position_id) !== String(old.broker_position_id)
      || Number(leg.lots) !== 0 || Number(leg.remaining_lots) !== 0
      || stamp(leg.last_broker_observed_at) !== stamp(old.last_broker_observed_at)
      || stamp(leg.closed_at) !== stamp(old.closed_at)
      || (leg.last_broker_source_version??null) !== (old.last_broker_source_version??null)
      || JSON.stringify(leg.broker_deal_ids) !== JSON.stringify(old.broker_deal_ids)) {
      throw new Error('RECONCILED_TERMINAL_LEG_CONFLICT');
    }
  }
}

// Standalone full MT5 closure repair. This deliberately does not change
// runtime execution switches or assume that a follower/TP obligation ended.
function onlineClosureGuard(d1, workspaceId,groupId,legId,tradeAccountId,positionId,snapshot) {
  const environment=String(snapshot?.environment || '').toLowerCase();
  const initial=snapshot?.initialLots,closed=snapshot?.closedLots;
  const fullVolume=typeof initial==='number' && Number.isFinite(initial) && initial>0 && typeof closed==='number' && Number.isFinite(closed) && Math.abs(initial-closed)<=1e-8;
  const deals=snapshot?.deals;
  const exactDeals=Array.isArray(deals) && deals.length>0 && deals.length<=100 && deals.every(deal=>String(deal?.positionId)===String(positionId) && String(deal?.dealId??'').trim() && typeof deal.lots==='number' && Number.isFinite(deal.lots) && deal.lots>0) && new Set(deals.map(deal=>String(deal.dealId).trim())).size===deals.length && Math.abs(deals.reduce((sum,deal)=>sum+deal.lots,0)-closed)<=1e-8;
  const nonTpExit=Array.isArray(snapshot?.deals) && snapshot.deals.length>0 &&
    snapshot.deals.every(deal=>['OUT','OUT_BY','1','3'].includes(String(deal?.entry).toUpperCase())
      && ['SL','STOP_LOSS','4','CLIENT','MOBILE','WEB','EXPERT','MANUAL','0','1','2','3'].includes(String(deal?.reason).toUpperCase()));
  if (!snapshot?.accountId || !snapshot?.serverName || !['demo','live'].includes(environment)
    || snapshot.isLive !== (environment==='live') || snapshot.isOpen!==false || String(snapshot.positionId)!==String(positionId)
    || !nonTpExit || !fullVolume || !exactDeals) return null;
  const schema=d1?'':'trading_storage.';
  const args=[String(workspaceId),String(groupId),String(legId),String(tradeAccountId),String(positionId),String(snapshot.accountId),String(snapshot.serverName),environment,`trade-account:${tradeAccountId}`];
  const values=d1?[]:args;
  const p=n=>{if(d1){values.push(args[n-1]);return'?';}return'$'+n;};
  const sql=`EXISTS(SELECT 1 FROM ${schema}position_legs l JOIN ${schema}position_groups g ON g.id=l.position_group_id
    WHERE g.workspace_id=${p(1)} AND g.runtime_group_id=${p(2)} AND l.runtime_leg_id=${p(3)}
    AND g.trade_account_id=${p(4)} AND l.broker_position_id=${p(5)} AND l.status='OPEN' AND g.position_mode='HEDGED')
    AND (SELECT COUNT(*) FROM ${schema}position_legs l JOIN ${schema}position_groups g ON g.id=l.position_group_id
      WHERE g.workspace_id=${p(1)} AND g.trade_account_id=${p(4)} AND l.broker_position_id=${p(5)}
      AND l.status IN ('OPEN','PENDING','PLANNED'))=1
    AND EXISTS(SELECT 1 FROM ${schema}trade_accounts WHERE workspace_id=${p(1)} AND id=${p(4)}
      AND account_id=${p(6)} AND server_name=${p(7)} AND LOWER(environment)=${p(8)}
      AND LOWER(platform)='mt5' AND is_active=${d1?'1':'TRUE'})
    AND NOT EXISTS(SELECT 1 FROM ${schema}trading_account_followers WHERE workspace_id=${p(1)}
      AND (parent_account_id=${p(4)} OR follower_account_id=${p(4)}))
    AND NOT EXISTS(SELECT 1 FROM ${schema}destination_deliveries WHERE workspace_id=${p(1)}
      AND destination_type IN ('mt5','ctrader') AND (destination_ref IS NULL OR destination_ref IN (${p(4)}${d1?'':'::text'},${p(9)}))
      AND (status IN ('PENDING','RETRYABLE','UNCERTAIN') OR failure_class='STATE_BINDING_PENDING'))`;
  return {sql,values};
}

function pgUpsertSql(table, row, conflictColumns, schema = 'trading_storage') {
  const columns = Object.keys(row);
  const values = columns.map(column=>PG_JSON_COLUMNS.has(column)&&row[column]!=null ? JSON.stringify(row[column]) : row[column]);
  const conflict = conflictColumns.join(', ');
  const updates = columns.filter(column => !conflictColumns.includes(column)).map(column => `${column} = EXCLUDED.${column}`);
  const sql = `INSERT INTO ${schema}.${table} (${columns.join(', ')}) VALUES (${placeholders(columns.length).map((p,i)=>PG_JSON_COLUMNS.has(columns[i]) ? `${p}::jsonb` : p).join(', ')}) ON CONFLICT (${conflict}) DO UPDATE SET ${updates.join(', ')} RETURNING id`;
  return { sql, values };
}

function toCandidate(row) {
  const group = decodeD1Row(row.position_groups || {});
  const asNumberOrNull = value => value == null ? null : Number(value);
  return {
    workspaceId: String(row.workspace_id || ''), groupId: String(group.runtime_group_id || row.position_group_id || ''),
    persistenceGroupId: String(row.position_group_id || ''), tradeAccountId: String(group.trade_account_id || ''),
    sourceEventId: String(group.source_event_id || ''), sourceInstanceId: group.source_instance_id == null ? null : String(group.source_instance_id),
    sourceEventIds: Array.isArray(group.source_event_ids) ? group.source_event_ids.map(String) : [],
    threadId: group.thread_id == null ? null : String(group.thread_id), symbol: String(group.canonical_symbol || ''),
    side: String(group.side || '').toUpperCase(), orderType: String(group.order_type || '').toUpperCase(),
    entry: group.entry && typeof group.entry === 'object' ? group.entry : {},
    groupStopLoss: asNumberOrNull(group.stop_loss), groupCreatedAt: group.created_at ? new Date(group.created_at).getTime() : undefined,
    groupUpdatedAt: group.updated_at ? new Date(group.updated_at).getTime() : undefined,
    legId: String(row.runtime_leg_id || ''), targetIndex: Number(row.logical_target_index ?? row.target_index),
    lots: Number(row.lots), executedLots: asNumberOrNull(row.executed_lots), brokerPositionId: String(row.broker_position_id || ''),
    stopLoss: asNumberOrNull(row.stop_loss ?? group.stop_loss), takeProfit: asNumberOrNull(row.take_profit),
    lastBrokerObservedAt: row.last_broker_observed_at ? new Date(row.last_broker_observed_at).getTime() : undefined,
    lastBrokerStatus: row.last_broker_status == null ? null : String(row.last_broker_status),
    lastBrokerSourceVersion: row.last_broker_source_version == null ? null : String(row.last_broker_source_version),
    lastBrokerSnapshotFingerprint: row.last_broker_snapshot_fingerprint == null ? null : String(row.last_broker_snapshot_fingerprint),
    createdAt: row.created_at ? new Date(row.created_at).getTime() : undefined,
  };
}

function validCandidate(row) {
  return row.workspaceId && row.groupId && row.tradeAccountId && row.legId && row.brokerPositionId
    && Number.isInteger(row.targetIndex) && row.targetIndex > 0;
}

export function createTradingTradeStatePersistence({ authority, postgresDatabase, now = () => new Date().toISOString(), idFactory = () => globalThis.crypto.randomUUID() } = {}) {
  if (!authority || !['d1', 'postgres'].includes(authority.kind)) throw new TypeError('Resolved D1 or PostgreSQL authority is required');
  if (authority.kind === 'postgres' && !postgresDatabase) throw new TypeError('Connected PostgreSQL database is required');

  async function saveGroup(group, { expectedVersion = null, onlineRepair = null, ownerRetirement = false } = {}) {
    if (expectedVersion !== null && (typeof expectedVersion !== 'string' || !expectedVersion || expectedVersion.length > 250000)) throw new Error('INVALID_TRADE_STATE_REPAIR_VERSION');
    const rows = groupToPersistenceRows(group);
    const onlineGuard = onlineRepair ? onlineClosureGuard(authority.kind==='d1',group.workspaceId,group.id,
      onlineRepair.legId,group.tradeAccountId,onlineRepair.brokerPositionId,onlineRepair.snapshot) : null;
    if (onlineRepair && (!expectedVersion || !onlineGuard || !rows.legs.some(l=>l.runtime_leg_id===String(onlineRepair.legId)
      && l.broker_position_id===String(onlineRepair.brokerPositionId) && l.status==='CLOSED' && l.last_broker_status==='CLOSURE_RECONCILED'))) {
      throw new Error('ONLINE_CLOSURE_NOT_ELIGIBLE');
    }
    // An owner retirement must not race a broker delivery that is still
    // in flight, retryable or awaiting state binding. Existing terminal
    // delivery history is not altered.
    if(ownerRetirement && expectedVersion===null)throw Error('OWNER_RETIREMENT_VERSION_REQUIRED');
    // Scope unresolved delivery checks to the exact historical group.
    // Unknown legacy identities block only when there is a current lease
    // or evidence of a concurrent operation after the owner snapshot.
    const retirementGuard = ownerRetirement ? (() => {
      const d1=authority.kind==='d1', schema=d1?'':'trading_storage.';
      const values=[];
      const slot=v=>{values.push(v);return d1?'?':'$'+values.length;};
      const workspace=slot(String(group.workspaceId)),account=slot(String(group.tradeAccountId)),ref=slot('trade-account:'+String(group.tradeAccountId));
      const groupId=slot(String(group.id));
      const groupExpr=d1?"json_extract(request_payload,'$.groupId')":"request_payload->>'groupId'";
      const nowIso=slot(new Date(now()).toISOString());
      const snapshotIso=slot(new Date(typeof ownerRetirement==='object'?ownerRetirement.snapshotAt:0).toISOString());
      const timeExpr=column=>d1?`julianday(${column})`:column;
      const timeParam=p=>d1?`julianday(${p})`:`${p}::timestamptz`;
      // A historical PENDING reservation without a lease or next attempt
      // cannot be claimed by the retry scanner. UNCERTAIN is also not
      // runnable. Preserve those delivery records and their evidence, but
      // do not let an exact, owner-confirmed old leg remain active forever.
      // All executable/retryable/binding-pending and fresh activity stays
      // guarded. This exception is limited to explicit owner retirement.
      const abandonedGroup=slot(String(group.id));
      const abandonedBefore=slot(new Date(typeof ownerRetirement==='object'?ownerRetirement.snapshotAt:0).toISOString());
      return {values,sql:`NOT EXISTS(SELECT 1 FROM ${schema}destination_deliveries
        WHERE workspace_id=${workspace} AND destination_type IN ('mt5','ctrader','trade_account')
        AND (destination_ref IS NULL OR destination_ref IN (${account},${ref}))
        AND (status IN ('PENDING','RETRYABLE','UNCERTAIN','RUNNING','PROCESSING','IN_FLIGHT') OR failure_class='STATE_BINDING_PENDING')
        AND (${groupExpr}=${groupId} OR (COALESCE(${groupExpr},'')='' AND
          ((lease_expires_at IS NOT NULL AND ${timeExpr('lease_expires_at')}>=${timeParam(nowIso)})
            OR status='RETRYABLE' OR (status='PENDING' AND lease_expires_at IS NOT NULL)
            OR status IN ('RUNNING','PROCESSING','IN_FLIGHT','UNCERTAIN') OR failure_class='STATE_BINDING_PENDING'
            OR ${timeExpr('updated_at')}>${timeParam(snapshotIso)})))
        AND NOT (COALESCE(${groupExpr},'')=${abandonedGroup}
          AND status IN ('PENDING','UNCERTAIN') AND lease_expires_at IS NULL AND next_attempt_at IS NULL
          AND COALESCE(failure_class,'') IN ('','UNCERTAIN')
          AND ${timeExpr('updated_at')} IS NOT NULL
          AND ${timeExpr('updated_at')}<=${timeParam(abandonedBefore)}))`};
    })():null;
    const event = {
      authorityEpoch: authority.authorityEpoch,
      direction: authority.kind === 'd1' ? 'd1_to_postgres' : 'postgres_to_d1',
      idempotencyKey: `trade-state:${expectedVersion === null ? idFactory() : globalThis.crypto.randomUUID()}`,
      entityType: 'trade_state_group', entityId: `${rows.group.workspace_id}:${rows.group.runtime_group_id}`,
      operation: 'upsert', payload: { group: rows.group, legs: rows.legs },
    };
    if (authority.kind === 'd1') {
      const groupId = idFactory();
      const terminalGuard = d1TerminalGuard(rows);
      const authoritySql = `EXISTS (SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=? AND writes_fenced=0)`;
      // For a repair, reserve the outbox mutation conditionally inside the
      // same transaction BEFORE changing the versioned rows. A rejected
      // version never writes any domain state or advances the sequence.
      const claimGuard = expectedVersion === null ? null : {
        sql: `EXISTS (SELECT 1 FROM trading_replication_journal WHERE direction=? AND authority_epoch=? AND idempotency_key=?)`,
        values: [event.direction, authority.authorityEpoch, event.idempotencyKey],
      };
      const writeGuard = claimGuard || terminalGuard;
      const groupWrite = d1UpsertStatement(authority.binding, 'position_groups', rows.group, {
        id: groupId, conflict: ['workspace_id', 'runtime_group_id'], guardValues: [authority.authorityEpoch], terminalGuard: writeGuard,
      });
      const statements = [groupWrite, ...rows.legs.map((leg, index) => d1LegUpsertStatement(
        authority.binding, leg, idFactory(), rows.group, authority.authorityEpoch, writeGuard,
      ))];
      const versionCheck = expectedVersion === null ? '' : ` AND EXISTS(SELECT 1 FROM position_groups g WHERE g.workspace_id=? AND g.runtime_group_id=? AND ${d1RepairVersionSql}=?)`;
      const versionValues = expectedVersion === null ? [] : [rows.group.workspace_id,rows.group.runtime_group_id,expectedVersion];
      const guardSql = `${authoritySql} AND (${terminalGuard.sql})${versionCheck}${onlineGuard ? ` AND (${onlineGuard.sql})` : ''}${retirementGuard ? ` AND (${retirementGuard.sql})` : ''}`;
      const journal = prepareD1ReplicationAppendStatements(authority.binding, event, {
        now: () => now(), retainLocalClaim: Boolean(claimGuard), guardSql, guardValues: [authority.authorityEpoch, ...terminalGuard.values, ...versionValues, ...(onlineGuard?.values || []),...(retirementGuard?.values || [])],
      });
      const results = await authority.binding.batch(claimGuard ? [...journal.statements,...statements] : [...statements,...journal.statements]);
      if (claimGuard && Number(results?.[1]?.meta?.changes || 0) !== 1) {
        await verifyTradingStorageAuthority(authority,{postgresDatabase});
        throw new Error('TRADE_STATE_REPAIR_VERSION_CONFLICT');
      }
      if (Number(results?.[claimGuard ? 2 : 0]?.meta?.changes || 0) !== 1) {
        await verifyTradingStorageAuthority(authority, { postgresDatabase });
        throw new Error('RECONCILED_TERMINAL_LEG_CONFLICT');
      }
    } else {
      await postgresDatabase.transaction(async query => {
        const result = await query(`SELECT active_authority, authority_epoch, writes_fenced FROM trading_storage.authority_control WHERE singleton_id = 1 FOR SHARE`);
        const row = result.rows?.[0];
        if (!row || row.active_authority !== 'postgres' || Number(row.authority_epoch) !== Number(authority.authorityEpoch) || row.writes_fenced !== false) {
          throw new Error('Trading storage authority changed or is fenced during trade-state update');
        }
        if (expectedVersion !== null) {
          const current = (await query(`SELECT to_jsonb(g) AS raw_group FROM trading_storage.position_groups g
            WHERE workspace_id=$1 AND runtime_group_id=$2 FOR UPDATE`,[rows.group.workspace_id,rows.group.runtime_group_id])).rows?.[0]?.raw_group;
          if (!current) throw new Error('TRADE_STATE_REPAIR_VERSION_CONFLICT');
          const currentLegs = (await query(`SELECT to_jsonb(l) AS raw_leg FROM trading_storage.position_legs l
            WHERE position_group_id=$1 ORDER BY id FOR UPDATE`,[current.id])).rows?.map(r=>r.raw_leg) || [];
          if (pgRepairVersion(current,currentLegs) !== expectedVersion) throw new Error('TRADE_STATE_REPAIR_VERSION_CONFLICT');
        }
        if(retirementGuard){
          const ok=(await query(`SELECT (${retirementGuard.sql}) AS eligible`,retirementGuard.values)).rows?.[0];
          if(ok?.eligible!==true)throw Error('TRADE_STATE_REPAIR_VERSION_CONFLICT');
        }
        if (onlineGuard) {
          // Lock the account during the conditional repair. Follower links and
          // outstanding account deliveries are rechecked in this transaction.
          await query('SELECT id FROM trading_storage.trade_accounts WHERE workspace_id=$1 AND id=$2 FOR UPDATE',[group.workspaceId,group.tradeAccountId]);
          const eligible=(await query(`SELECT (${onlineGuard.sql}) AS eligible`,onlineGuard.values)).rows?.[0];
          if (eligible?.eligible!==true) throw new Error('ONLINE_CLOSURE_NOT_ELIGIBLE');
        }
        const groupUpsert = pgUpsertSql('position_groups', rows.group, ['workspace_id', 'runtime_group_id']);
        const saved = await query(groupUpsert.sql, groupUpsert.values);
        const groupId = saved.rows?.[0]?.id;
        if (!groupId) throw new Error('Trade-state group upsert did not return its row id');
        await assertPostgresTerminalGuard(query, groupId, rows.legs);
        for (const leg of rows.legs) {
          const legRow = { ...leg, position_group_id: groupId };
          delete legRow.id;
          const upsert = pgUpsertSql('position_legs', legRow, ['position_group_id', 'runtime_leg_id']);
          await query(upsert.sql, upsert.values);
        }
        await appendPostgresReplicationEventInTransaction(query, event, { now: () => new Date(now()) });
      });
    }
    return group;
  }

  async function loadGroup(workspaceId, groupId) {
    if (authority.kind === 'd1') {
      const row = await authority.binding.prepare(`SELECT * FROM position_groups WHERE workspace_id = ? AND (runtime_group_id = ? OR id = ?) ORDER BY CASE WHEN runtime_group_id = ? THEN 0 ELSE 1 END LIMIT 1`).bind(String(workspaceId), String(groupId), String(groupId), String(groupId)).first();
      if (!row) return null;
      const legs = await authority.binding.prepare(`SELECT * FROM position_legs WHERE position_group_id = ? ORDER BY target_index`).bind(row.id).all();
      return persistenceRowsToGroup({ ...decodeD1Row(row), position_legs: (legs.results || []).map(decodeD1Row) });
    }
    const result = await postgresDatabase.query(`SELECT g.*, COALESCE(jsonb_agg(to_jsonb(l) ORDER BY l.target_index) FILTER (WHERE l.id IS NOT NULL), '[]'::jsonb) AS position_legs FROM trading_storage.position_groups g LEFT JOIN trading_storage.position_legs l ON l.position_group_id = g.id WHERE g.workspace_id = $1 AND (g.runtime_group_id = $2 OR g.id::text = $2) GROUP BY g.id ORDER BY CASE WHEN g.runtime_group_id = $2 THEN 0 ELSE 1 END LIMIT 1`, [String(workspaceId), String(groupId)]);
    return result.rows?.[0] ? persistenceRowsToGroup(result.rows[0]) : null;
  }

  // Coherent, read-only group and version snapshot for conditional repair.
  // No ordinary trading reads use this extra version representation.
  async function loadGroupForRepair(workspaceId, groupId) {
    await verifyTradingStorageAuthority(authority,{postgresDatabase});
    if (authority.kind === 'd1') {
      const row=await authority.binding.prepare(`SELECT ${d1RepairVersionSql} AS version FROM position_groups g
        WHERE g.workspace_id=? AND g.runtime_group_id=? LIMIT 1`).bind(String(workspaceId),String(groupId)).first();
      if(!row?.version)return null;
      const parsed=JSON.parse(row.version);
      return {group:persistenceRowsToGroup({...decodeD1Row(parsed.group),position_legs:parsed.legs.map(decodeD1Row)}),version:row.version};
    }
    const row=(await postgresDatabase.query(`SELECT to_jsonb(g) AS raw_group,
      COALESCE(jsonb_agg(to_jsonb(l) ORDER BY l.id) FILTER (WHERE l.id IS NOT NULL),'[]'::jsonb) AS raw_legs
      FROM trading_storage.position_groups g LEFT JOIN trading_storage.position_legs l ON l.position_group_id=g.id
      WHERE g.workspace_id=$1 AND g.runtime_group_id=$2 GROUP BY g.id LIMIT 1`,[String(workspaceId),String(groupId)])).rows?.[0];
    if(!row?.raw_group)return null;
    return {group:persistenceRowsToGroup({...row.raw_group,position_legs:row.raw_legs}),version:pgRepairVersion(row.raw_group,row.raw_legs)};
  }

  async function loadActive(workspaceId) {
    await verifyTradingStorageAuthority(authority, { postgresDatabase });
    let rows;
    if (authority.kind === 'd1') {
      rows = [];
      const legJson = ACTIVE_LEG_COLUMNS.map(column => `'${column}', l.${column}`).join(', ');
      const pageSize = 500;
      for (let offset = 0; ; offset += pageSize) {
        const result = await authority.binding.prepare(`SELECT g.*, COALESCE(json_group_array(json_object(${legJson})) FILTER (WHERE l.id IS NOT NULL), '[]') AS position_legs
          FROM position_groups g LEFT JOIN position_legs l ON l.position_group_id = g.id
          WHERE g.workspace_id = ? AND g.status IN (?, ?, ?) GROUP BY g.id
          ORDER BY g.updated_at DESC, g.id LIMIT ? OFFSET ?`)
          .bind(String(workspaceId), ...ACTIVE_STATUSES, pageSize, offset).all();
        const page = result.results || [];
        for (const group of page) {
          let legs = [];
          try { legs = JSON.parse(group.position_legs || '[]'); } catch { throw new Error('active trade state recovery returned invalid leg JSON'); }
          rows.push({ ...decodeD1Row(group), position_legs: legs.map(decodeD1Row) });
        }
        if (page.length < pageSize) break;
      }
    } else {
      const result = await postgresDatabase.query(`SELECT g.*, COALESCE(jsonb_agg(to_jsonb(l) ORDER BY l.target_index) FILTER (WHERE l.id IS NOT NULL), '[]'::jsonb) AS position_legs FROM trading_storage.position_groups g LEFT JOIN trading_storage.position_legs l ON l.position_group_id = g.id WHERE g.workspace_id = $1 AND g.status = ANY($2::text[]) GROUP BY g.id ORDER BY g.updated_at DESC`, [String(workspaceId), ACTIVE_STATUSES]);
      rows = result.rows || [];
    }
    return rows.map(persistenceRowsToGroup);
  }

  async function listPendingOrderLifecycles({ limit = 200 } = {}) {
    await verifyTradingStorageAuthority(authority, { postgresDatabase });
    const size = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 200)));
    const sql = `SELECT l.workspace_id, l.runtime_leg_id, l.broker_order_id, l.created_at, l.lots, l.requested_lots, l.lifecycle_role, l.parent_leg_id, l.originating_order_id, l.last_broker_observed_at, g.runtime_group_id, g.trade_account_id, g.canonical_symbol
      FROM ${authority.kind === 'd1' ? '' : 'trading_storage.'}position_legs l JOIN ${authority.kind === 'd1' ? '' : 'trading_storage.'}position_groups g ON g.id = l.position_group_id
      WHERE l.status = 'PENDING' AND l.lifecycle_tracking_enabled = ${authority.kind === 'd1' ? '1' : 'true'} AND l.broker_order_id IS NOT NULL
      ORDER BY l.created_at ASC, l.id ASC LIMIT ${authority.kind === 'd1' ? '?' : '$1'}`;
    const rows = authority.kind === 'd1'
      ? (await authority.binding.prepare(sql).bind(size).all()).results || []
      : (await postgresDatabase.query(sql, [size])).rows || [];
    return rows.map(row => ({ workspaceId: String(row.workspace_id), groupId: String(row.runtime_group_id || ''), tradeAccountId: String(row.trade_account_id || ''), legId: String(row.runtime_leg_id || ''), brokerOrderId: String(row.broker_order_id || ''), symbol: String(row.canonical_symbol || ''), createdAt: row.created_at ? new Date(row.created_at).getTime() : undefined, requestedLots: row.requested_lots == null ? Number(row.lots) : Number(row.requested_lots), lifecycleRole: row.lifecycle_role ?? null, parentLegId: row.parent_leg_id ?? null, originatingOrderId: row.originating_order_id ?? null, lastBrokerObservedAt: row.last_broker_observed_at ? new Date(row.last_broker_observed_at).getTime() : null }))
      .filter(row => row.workspaceId && row.groupId && row.tradeAccountId && row.legId && row.brokerOrderId && row.symbol);
  }

  async function hasSourceEventGroup(workspaceId, eventId, externalEventId) {
    if (!workspaceId || !eventId) return false;
    await verifyTradingStorageAuthority(authority, { postgresDatabase });
    const schema = authority.kind === 'd1' ? '' : 'trading_storage.';
    const sql = authority.kind === 'd1'
      ? `SELECT 1 AS found FROM ${schema}position_groups WHERE workspace_id=? AND (source_event_id=? OR EXISTS (SELECT 1 FROM json_each(COALESCE(source_event_ids,'[]')) WHERE value=?)) LIMIT 1`
      : `SELECT 1 AS found FROM ${schema}position_groups WHERE workspace_id=$1 AND (source_event_id=$2 OR source_event_ids @> $3::text[]) LIMIT 1`;
    const values = authority.kind === 'd1'
      ? [String(workspaceId), String(eventId), String(externalEventId || '')]
      : [String(workspaceId), String(eventId), [String(externalEventId || '')]];
    const rows = authority.kind === 'd1'
      ? (await authority.binding.prepare(sql).bind(...values).all()).results || []
      : (await postgresDatabase.query(sql, values)).rows || [];
    return rows.length > 0;
  }

  async function listBrokerTpProtectionCandidates({ pageSize = 50, pageSeed = 0, observationDueBefore = null, repairMode = false } = {}) {
    const limit = Math.max(1, Math.min(500, Math.trunc(Number(pageSize)) || 50));
    // `pageSeed` remains part of the call contract for compatibility with
    // older runtimes, but due ordering is now the durable fairness mechanism.
    // Rotating OFFSET pages required an extra COUNT query and could repeatedly
    // skip newly-due legs when the population changed between scans.
    void pageSeed;
    await verifyTradingStorageAuthority(authority, { postgresDatabase });
    const schema = authority.kind === 'd1' ? '' : 'trading_storage.';
    // Select only due open broker-bound legs. The runtime caps this page, but
    // deliberately keeps each leg so protection edits on fast and completed
    // positions are both observable.
    // Protection snapshots must include the fast starter even when its TP is
    // still null and later completion legs already have targets. The previous
    // TP-only eligibility rule silently skipped exactly that broker position.
    const eligiblePositionPredicate = '1=1';
    const duePredicate = observationDueBefore && !repairMode
      ? `(l.last_broker_observed_at IS NULL OR l.last_broker_observed_at < ${authority.kind === 'd1' ? '?' : '$1'}) AND`
      : '';
    const dueValues = observationDueBefore && !repairMode ? [String(observationDueBefore)] : [];
    const limitParam = authority.kind === 'd1' ? '?' : `$${dueValues.length + 1}`;
    // Maintenance scans rotate bounded pages even if the first page contains
    // unresolved or follower-linked records that must not be mutated.
    let offset = 0;
    if (repairMode) {
      const countSql = `SELECT COUNT(*) AS total FROM ${schema}position_legs l JOIN ${schema}position_groups g ON g.id=l.position_group_id
        WHERE l.status='OPEN' AND g.status='OPEN' AND l.broker_position_id IS NOT NULL`;
      const countRow = authority.kind === 'd1' ? await authority.binding.prepare(countSql).first()
        : (await postgresDatabase.query(countSql)).rows?.[0];
      const pages = Math.max(1, Math.ceil(Number(countRow?.total || 0) / limit));
      offset = (Math.max(0, Math.trunc(Number(pageSeed) || 0)) % pages) * limit;
    }
    const repairOffset = repairMode ? (authority.kind === 'd1' ? ' OFFSET ?' : ' OFFSET $2') : '';
    const orderBy = repairMode ? 'l.created_at ASC, l.id ASC'
      : 'CASE WHEN l.last_broker_observed_at IS NULL THEN 0 ELSE 1 END, l.last_broker_observed_at ASC, l.created_at ASC, l.id ASC';
    const queryValues = [...dueValues, limit, ...(repairMode ? [offset] : [])];
    const rowsSql = `SELECT l.workspace_id, l.position_group_id, l.runtime_leg_id, l.target_index, l.logical_target_index, l.lots, l.executed_lots, l.broker_position_id, l.stop_loss, l.take_profit, l.last_broker_observed_at, l.last_broker_status, l.last_broker_source_version, l.last_broker_snapshot_fingerprint, l.created_at,
      g.runtime_group_id, g.trade_account_id, g.source_event_id, g.source_instance_id, g.source_event_ids, g.thread_id, g.canonical_symbol, g.side, g.order_type, g.entry, g.stop_loss AS group_stop_loss, g.status AS group_status, g.created_at AS group_created_at, g.updated_at AS group_updated_at
      FROM ${schema}position_legs l JOIN ${schema}position_groups g ON g.id=l.position_group_id WHERE ${duePredicate} l.status='OPEN' AND g.status='OPEN' AND l.broker_position_id IS NOT NULL AND ${eligiblePositionPredicate}
      ORDER BY ${orderBy} LIMIT ${limitParam}${repairOffset}`;
    let rows;
    if (authority.kind === 'd1') rows = (await authority.binding.prepare(rowsSql).bind(...queryValues).all()).results || [];
    else rows = (await postgresDatabase.query(rowsSql, queryValues)).rows || [];
    return rows.map(row => toCandidate({ ...row, position_groups: {
      runtime_group_id: row.runtime_group_id, trade_account_id: row.trade_account_id, source_event_id: row.source_event_id,
      source_instance_id: row.source_instance_id, source_event_ids: row.source_event_ids, thread_id: row.thread_id,
      canonical_symbol: row.canonical_symbol, side: row.side, order_type: row.order_type, entry: row.entry,
      stop_loss: row.group_stop_loss, created_at: row.group_created_at, updated_at: row.group_updated_at,
    } })).filter(validCandidate);
  }

  /**
   * Read-only discovery of suspected terminal positions. No date predicate:
   * broker activity evidence, not age, selects candidates. The row identity
   * and version are captured for a later separately authorized CAS repair.
   * This query does not prove closure, and is never used to exclude a leg
   * from normal monitoring.
   */
  async function listHistoricalClosureCandidates({ workspaceId, afterId = null, pageSize = 100 } = {}) {
    if (!String(workspaceId || '').trim()) throw new TypeError('workspaceId is required');
    await verifyTradingStorageAuthority(authority, { postgresDatabase });
    const d1 = authority.kind === 'd1';
    const schema = d1 ? '' : 'trading_storage.';
    const params = [String(workspaceId)];
    const slot = value => { params.push(value); return d1 ? '?' : '$' + params.length; };
    const cursor = afterId == null ? '' : `AND l.id > ${slot(String(afterId))}`;
    const limit = slot(Math.max(1, Math.min(200, Math.trunc(Number(pageSize)) || 100)));
    const sql = `SELECT l.id AS row_id, l.workspace_id, l.runtime_leg_id, l.broker_position_id,
      l.status AS leg_status, l.updated_at AS leg_updated_at, l.last_broker_observed_at,
      l.last_broker_status, l.last_broker_source_version, l.remaining_lots,
      g.runtime_group_id, g.trade_account_id, g.status AS group_status, g.updated_at AS group_updated_at
      FROM ${schema}position_legs l JOIN ${schema}position_groups g ON g.id=l.position_group_id AND g.workspace_id=l.workspace_id
      WHERE l.workspace_id=${d1?'?':'$1'} AND l.status='OPEN' AND l.broker_position_id IS NOT NULL
      AND ((l.last_broker_status='ACTIVITY_CONFIRMED' AND l.last_broker_source_version IN ('STOP_LOSS','MANUAL','TAKE_PROFIT'))
        OR l.last_broker_status='TP_CONFIRMED') ${cursor}
      ORDER BY l.id ASC LIMIT ${limit}`;
    const rows = d1 ? (await authority.binding.prepare(sql).bind(...params).all()).results || []
      : (await postgresDatabase.query(sql, params)).rows || [];
    return { candidates: rows, nextCursor: rows.length ? String(rows[rows.length-1].row_id) : null };
  }

  // Owner-only finite manifest: discover all currently OPEN bound positions,
  // never pending orders. Fresh broker history, not age or stored hints, is
  // the authority for a later repair. Call only from the authenticated admin
  // endpoint. A row already retired during the sweep is harmlessly absent.
  async function listHistoricalRepairManifestPage({ afterId = null, rowId = null, pageSize = 100 } = {}) {
    await verifyTradingStorageAuthority(authority,{postgresDatabase});
    const d1=authority.kind==='d1',schema=d1?'':'trading_storage.';
    const params=[];
    const slot=value=>{params.push(value);return d1?'?':'$'+params.length;};
    const filter=rowId!=null ? `AND l.id=${slot(String(rowId))}` : afterId!=null ? `AND l.id>${slot(String(afterId))}`:'';
    const limit=slot(rowId!=null?1:Math.max(1,Math.min(200,Math.trunc(Number(pageSize))||100)));
    const sql=`SELECT l.id AS row_id,l.workspace_id,l.runtime_leg_id,l.broker_position_id,l.created_at,
      g.runtime_group_id,g.trade_account_id,g.canonical_symbol,g.side,g.created_at AS group_created_at
      FROM ${schema}position_legs l JOIN ${schema}position_groups g ON g.id=l.position_group_id AND g.workspace_id=l.workspace_id
      WHERE l.status='OPEN' AND l.broker_position_id IS NOT NULL ${filter} ORDER BY l.id ASC LIMIT ${limit}`;
    const rows=d1?(await authority.binding.prepare(sql).bind(...params).all()).results||[]:(await postgresDatabase.query(sql,params)).rows||[];
    return {candidates:rows.map(r=>({rowId:String(r.row_id),workspaceId:String(r.workspace_id),groupId:String(r.runtime_group_id),
      legId:String(r.runtime_leg_id),tradeAccountId:String(r.trade_account_id),brokerPositionId:String(r.broker_position_id),
      symbol:String(r.canonical_symbol),side:String(r.side),openedAt:new Date(r.group_created_at||r.created_at).getTime()})),
      nextCursor:rows.length?String(rows[rows.length-1].row_id):null};
  }

  /**
   * Persist broker observation evidence without rewriting the full position
   * group. The runtime calls this only after TradeStateStore has validated the
   * observation and rejected same/older timestamps.
   */
  async function recordBrokerObservation(workspaceId, groupId, legId, observation = {}) {
    const observedAt = Number(observation.observedAt);
    const status = String(observation.status || '').trim().toUpperCase();
    if (!(Number.isFinite(observedAt) && observedAt >= 0) || !status) throw new TypeError('valid broker observation is required');
    const observedIso = new Date(observedAt).toISOString();
    const sourceVersion = observation.sourceVersion == null ? null : String(observation.sourceVersion).slice(0, 200);
    const snapshotFingerprint = observation.snapshotFingerprint == null ? null : String(observation.snapshotFingerprint).slice(0, 200);
    const dealIds = Array.isArray(observation.dealIds)
      ? [...new Set(observation.dealIds.map((id) => String(id).trim()).filter(Boolean))].slice(0, 100)
      : [];
    const patch = {
      last_broker_observed_at: observedIso,
      last_broker_source_version: sourceVersion,
      last_broker_status: status,
      last_broker_snapshot_fingerprint: snapshotFingerprint,
      ...(dealIds.length ? { broker_deal_ids: dealIds } : {}),
      ...(Object.hasOwn(observation, 'stopLoss') ? { stop_loss: observation.stopLoss == null ? null : Number(observation.stopLoss) } : {}),
      ...(Object.hasOwn(observation, 'takeProfit') ? { take_profit: observation.takeProfit == null ? null : Number(observation.takeProfit) } : {}),
    };
    for (const field of ['stop_loss', 'take_profit']) {
      if (Object.hasOwn(patch, field) && patch[field] != null && !(Number.isFinite(patch[field]) && patch[field] > 0)) {
        throw new TypeError(`broker observation ${field} must be a positive price or null`);
      }
    }
    const replicateObservation = ['TP_CONFIRMED', 'ACTIVITY_CONFIRMED', 'PROTECTION_SYNCED'].includes(status) || dealIds.length > 0
      || Object.hasOwn(observation, 'stopLoss') || Object.hasOwn(observation, 'takeProfit');
    const event = {
      authorityEpoch: authority.authorityEpoch,
      direction: authority.kind === 'd1' ? 'd1_to_postgres' : 'postgres_to_d1',
      idempotencyKey: `broker-observation:${workspaceId}:${groupId}:${legId}:${observedIso}`,
      entityType: 'trade_state_broker_observation',
      entityId: `${workspaceId}:${groupId}:${legId}`,
      operation: 'upsert',
      payload: { workspace_id: String(workspaceId), runtime_group_id: String(groupId), runtime_leg_id: String(legId), patch },
    };
    if (authority.kind === 'd1') {
      const encodedPatch = encodeD1Row(patch);
      const columns = Object.keys(encodedPatch);
      const assignments = columns.map((column) => `${column} = ?`).join(', ');
      const update = authority.binding.prepare(`
        UPDATE position_legs SET ${assignments}
        WHERE position_group_id = (
          SELECT g.id FROM position_groups g
          WHERE g.workspace_id = ? AND g.runtime_group_id = ?
        )
          AND runtime_leg_id = ?
          AND (last_broker_observed_at IS NULL OR last_broker_observed_at < ?)
          AND NOT (status='CLOSED' AND COALESCE(last_broker_status,'')='CLOSURE_RECONCILED')
          AND substr(COALESCE(failure_code,''),1,14)<>'OWNER_RETIRED:'
          AND EXISTS (
            SELECT 1 FROM trading_storage_control
            WHERE singleton_id = 1 AND active_authority = 'd1'
              AND authority_epoch = ? AND writes_fenced = 0
          )
      `).bind(...columns.map((column) => encodedPatch[column]), String(workspaceId), String(groupId), String(legId), observedIso, authority.authorityEpoch);
      // Keep the local freshness cursor for scheduling, but only journal a
      // material change. Evaluate the old leg inside the same D1 transaction
      // before updating it, never via a stale caller-side snapshot.
      const statements = [];
      if (replicateObservation) {
        const materialColumns = columns.filter(column => column !== 'last_broker_observed_at');
        const difference = materialColumns.map(column => `l.${column} IS NOT ?`).join(' OR ');
        const journal = prepareD1ReplicationAppendStatements(authority.binding, event, {
          now: () => observedIso,
          guardSql: `EXISTS (
            SELECT 1 FROM position_legs l JOIN position_groups g ON g.id = l.position_group_id
            WHERE g.workspace_id = ? AND g.runtime_group_id = ? AND l.runtime_leg_id = ?
              AND (l.last_broker_observed_at IS NULL OR l.last_broker_observed_at < ?)
              AND NOT (l.status='CLOSED' AND COALESCE(l.last_broker_status,'')='CLOSURE_RECONCILED')
              AND substr(COALESCE(l.failure_code,''),1,14)<>'OWNER_RETIRED:'
              AND (l.last_broker_observed_at IS NULL OR ${difference})
          ) AND EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=? AND writes_fenced=0)`,
          guardValues: [String(workspaceId), String(groupId), String(legId), observedIso,
            ...materialColumns.map(column => encodedPatch[column]), authority.authorityEpoch],
        });
        statements.push(...journal.statements);
      }
      statements.push(update);
      const results = await authority.binding.batch(statements);
      if (Number(results?.[statements.length-1]?.meta?.changes || 0) !== 1) {
        await verifyTradingStorageAuthority(authority, { postgresDatabase });
        return { outcome: 'STALE' };
      }
      if (replicateObservation && Number(results?.[0]?.meta?.changes || 0) !== Number(results?.[1]?.meta?.changes || 0)) throw new Error('Broker observation replication journal append failed');
      return { outcome: 'APPLIED' };
    }

    await verifyTradingStorageAuthority(authority, { postgresDatabase });
    return postgresDatabase.transaction(async query => {
      const authorityResult = await query(`SELECT active_authority, authority_epoch, writes_fenced FROM trading_storage.authority_control WHERE singleton_id = 1 FOR SHARE`);
      const control = authorityResult.rows?.[0];
      if (!control || control.active_authority !== 'postgres' || Number(control.authority_epoch) !== Number(authority.authorityEpoch) || control.writes_fenced !== false) {
        throw new Error('Trading storage authority changed or is fenced during broker observation update');
      }
      const values = [observedIso, sourceVersion, status, snapshotFingerprint];
      const assignments = [
        'last_broker_observed_at = $1', 'last_broker_source_version = $2',
        'last_broker_status = $3', 'last_broker_snapshot_fingerprint = $4',
      ];
      if (dealIds.length) { values.push(JSON.stringify(dealIds)); assignments.push(`broker_deal_ids = $${values.length}::jsonb`); }
      // Match the D1 patch exactly: omission preserves the sibling value,
      // while an explicitly supplied null removes that protection.
      for (const field of ['stop_loss', 'take_profit']) {
        if (!Object.hasOwn(patch, field)) continue;
        values.push(patch[field]);
        assignments.push(`${field} = $${values.length}`);
      }
      const workspaceParam = values.length + 1;
      const groupParam = values.length + 2;
      const legParam = values.length + 3;
      const observedParam = values.length + 4;
      values.push(String(workspaceId), String(groupId), String(legId), observedIso);
      const materialDifference = assignments.slice(1).map(assignment => {
        const [column, value] = assignment.split(' = ');
        return `previous.${column} IS DISTINCT FROM ${value}`;
      }).join(' OR ');
      const updated = await query(`
        WITH previous AS MATERIALIZED (
          SELECT l.* FROM trading_storage.position_legs l
          JOIN trading_storage.position_groups g ON l.position_group_id=g.id
          WHERE g.workspace_id=$${workspaceParam} AND g.runtime_group_id=$${groupParam}
            AND l.runtime_leg_id=$${legParam}
          FOR UPDATE OF l
        )
        UPDATE trading_storage.position_legs l SET ${assignments.join(', ')}
        FROM trading_storage.position_groups g, previous
        WHERE l.id=previous.id AND l.position_group_id = g.id AND g.workspace_id = $${workspaceParam}
          AND g.runtime_group_id = $${groupParam} AND l.runtime_leg_id = $${legParam}
          AND (l.last_broker_observed_at IS NULL OR l.last_broker_observed_at < $${observedParam})
          AND NOT (l.status='CLOSED' AND COALESCE(l.last_broker_status,'')='CLOSURE_RECONCILED')
          AND substr(COALESCE(l.failure_code,''),1,14)<>'OWNER_RETIRED:'
        RETURNING l.id, (previous.last_broker_observed_at IS NULL OR ${materialDifference}) AS replication_required
      `, values);
      if (!updated.rows?.[0]?.id) return { outcome: 'STALE' };
      if (replicateObservation && updated.rows[0].replication_required !== false) await appendPostgresReplicationEventInTransaction(query, event, { now: () => new Date(observedIso) });
      return { outcome: 'APPLIED' };
    });
  }

  // Conservative maintenance-only eligibility: no new broker commands,
  // no competing open binding, no enabled follower relationship and no
  // unresolved delivery obligation in this workspace. A missing schema or
  // unavailable authority fails closed. Caller must also drain ingress and
  // consumers; these reads are not a distributed execution lock.
  async function checkBrokerActivityRepairEligibility(workspaceId, groupId, legId, tradeAccountId, brokerPositionId, snapshot = {}) {
    await verifyTradingStorageAuthority(authority, { postgresDatabase });
    const d1 = authority.kind === 'd1';
    const schema = d1 ? '' : 'trading_storage.';
    const controls = d1 ? 'trading_runtime_controls' : 'trading_storage.runtime_controls';
    const environment = String(snapshot.environment || '').toLowerCase();
    if (!snapshot.accountId || !snapshot.serverName || !['demo', 'live'].includes(environment)
      || snapshot.isLive !== (environment === 'live')) return { eligible: false, reason: 'BROKER_IDENTITY_UNVERIFIED' };
    const args = [String(workspaceId), String(groupId), String(legId), String(tradeAccountId), String(brokerPositionId),
      String(snapshot.accountId), String(snapshot.serverName), environment];
    const params = d1 ? [] : args;
    const p = n => { if (d1) { params.push(args[n - 1]); return '?'; } return '$' + n; };
    const sql = `SELECT
      (SELECT COUNT(*) FROM ${schema}position_legs l JOIN ${schema}position_groups g ON g.id=l.position_group_id
        WHERE g.workspace_id=${p(1)} AND g.runtime_group_id=${p(2)} AND l.runtime_leg_id=${p(3)}
          AND g.trade_account_id=${p(4)} AND l.broker_position_id=${p(5)} AND l.status='OPEN') AS exact_binding,
      (SELECT COUNT(*) FROM ${schema}position_legs l JOIN ${schema}position_groups g ON g.id=l.position_group_id
        WHERE g.workspace_id=${p(1)} AND g.trade_account_id=${p(4)} AND l.broker_position_id=${p(5)}
          AND l.status IN ('OPEN','PENDING','PLANNED')) AS active_bindings,
      (SELECT COUNT(*) FROM ${schema}trade_accounts WHERE workspace_id=${p(1)} AND id=${p(4)}
        AND account_id=${p(6)} AND server_name=${p(7)} AND LOWER(environment)=${p(8)}
        AND LOWER(platform)='mt5' AND is_active=${d1?'1':'TRUE'}) AS account_identity,
      (SELECT COUNT(*) FROM ${schema}trading_account_followers WHERE workspace_id=${p(1)}
        AND (parent_account_id=${p(4)} OR follower_account_id=${p(4)})) AS follower_links,
      (SELECT COUNT(*) FROM ${schema}destination_deliveries WHERE workspace_id=${p(1)}
        AND (status IN ('PENDING','RETRYABLE','UNCERTAIN') OR failure_class='STATE_BINDING_PENDING')) AS unresolved_deliveries,
      (SELECT COUNT(*) FROM ${controls} WHERE control_key IN ('trading_access_enabled','broker_execution_enabled','live_broker_execution_enabled')
        AND enabled=${d1?'0':'FALSE'}) AS disabled_controls`;
    const row = d1 ? await authority.binding.prepare(sql).bind(...params).first()
      : (await postgresDatabase.query(sql, params)).rows?.[0];
    if (!row || Number(row.disabled_controls) !== 3) return { eligible: false, reason: 'MAINTENANCE_CONTROLS_NOT_DISABLED' };
    if (Number(row.account_identity) !== 1) return { eligible: false, reason: 'BROKER_IDENTITY_UNVERIFIED' };
    if (Number(row.exact_binding) !== 1 || Number(row.active_bindings) !== 1) return { eligible: false, reason: 'POSITION_BINDING_NOT_UNIQUE' };
    if (Number(row.follower_links) !== 0) return { eligible: false, reason: 'FOLLOWER_REVIEW_REQUIRED' };
    if (Number(row.unresolved_deliveries) !== 0) return { eligible: false, reason: 'DELIVERY_REVIEW_REQUIRED' };
    return { eligible: true };
  }

  async function checkOnlineBrokerClosureEligibility(workspaceId,groupId,legId,tradeAccountId,positionId,snapshot) {
    await verifyTradingStorageAuthority(authority,{postgresDatabase});
    const guard=onlineClosureGuard(authority.kind==='d1',workspaceId,groupId,legId,tradeAccountId,positionId,snapshot);
    if(!guard)return{eligible:false,reason:'ONLINE_CLOSURE_NOT_ELIGIBLE'};
    const sql=`SELECT (${guard.sql}) AS eligible`;
    const result=authority.kind==='d1' ? await authority.binding.prepare(sql).bind(...guard.values).first()
      : (await postgresDatabase.query(sql,guard.values)).rows?.[0];
    return {eligible:result?.eligible===true||result?.eligible===1};
  }

  return { saveGroup, loadGroup, loadGroupForRepair, checkOnlineBrokerClosureEligibility, loadActive, listPendingOrderLifecycles, hasSourceEventGroup, listBrokerTpProtectionCandidates, recordBrokerObservation, checkBrokerActivityRepairEligibility, listHistoricalClosureCandidates, listHistoricalRepairManifestPage };
}
