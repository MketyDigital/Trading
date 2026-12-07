import {planTradingStorageSwitch} from './trading_storage_switch.js';
import {RETIRED_HISTORY_CONSUMER} from './d1_history_retirement.js';
import {DIRTY_TABLES} from './trading_dirty_keys.js';

// Administrative handoff only. This is not a public endpoint, nor an automatic
// failover. The coordinator must actually pause ingress/consumers and reconcile
// broker operations before supplying the switch evidence.
const marker='trading_standby_handoff';
const ddl=`CREATE TABLE IF NOT EXISTS ${marker} (singleton_id INTEGER PRIMARY KEY CHECK(singleton_id=1), authority_epoch INTEGER NOT NULL CHECK(authority_epoch>1), active_authority TEXT NOT NULL CHECK(active_authority IN ('d1','postgres')), updated_at TEXT NOT NULL)`;
const guardSql=condition=>"INSERT INTO trading_standby_apply_guard(id) SELECT CASE WHEN ("+condition+") THEN 1 ELSE 0 END ON CONFLICT(id) DO NOTHING";
const d1Control="SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage_control WHERE singleton_id=1";
const pgControl="SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage.authority_control WHERE singleton_id=1";
const d1Matches=(row,source,epoch)=>row?.active_authority===source&&Number(row.authority_epoch)===epoch&&Number(row.writes_fenced)===(source==='d1'?0:1);
const pgMatches=(row,source,epoch)=>row?.active_authority===source&&Number(row.authority_epoch)===epoch&&row.writes_fenced===(source==='d1');
const noD1Pending="NOT EXISTS(SELECT 1 FROM trading_standby_dirty_keys)";
const noLiveD1="EXISTS(SELECT 1 FROM trading_runtime_controls WHERE control_key='live_broker_execution_enabled' AND enabled=0)";
// PENDING is an unresolved reservation even if its lease has expired or is
// missing. UNCERTAIN and STATE_BINDING_PENDING must be reconciled with the
// broker, never silently deleted. RETRYABLE is durable and may cross the
// handoff only without an outstanding lease.
const unsettled="status IN ('PENDING','UNCERTAIN') OR failure_class='STATE_BINDING_PENDING' OR lease_expires_at IS NOT NULL";
const noUnsettledD1="NOT EXISTS(SELECT 1 FROM destination_deliveries WHERE "+unsettled+")";
const currentD1="EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority=? AND authority_epoch=? AND writes_fenced=?)";
async function verifyPgAdmin(query,expectedDatabase){
 const identity=(await query("SELECT current_database() AS db,(SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS admin,(SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname='trading_storage') AS owner")).rows[0];
 if(identity?.db!==expectedDatabase||identity.admin!==true||identity.owner!=='trading_owner')throw Error('Compact handoff administrative identity gate');
}
async function pgGate(query,source,epoch,expectedDatabase){
 await verifyPgAdmin(query,expectedDatabase);
 const control=(await query(pgControl+' FOR UPDATE')).rows[0];
 if(!pgMatches(control,source,epoch))throw Error('PostgreSQL handoff authority mismatch');
 const pending=(await query('SELECT EXISTS(SELECT 1 FROM trading_storage.standby_dirty_keys) AS pending')).rows[0];
 if(pending?.pending!==false)throw Error('PostgreSQL compact queue not empty');
 const live=(await query("SELECT enabled FROM trading_storage.runtime_controls WHERE control_key='live_broker_execution_enabled'")).rows[0];
 if(live?.enabled!==false)throw Error('Live execution must remain disabled during handoff');
 const deliveries=(await query('SELECT EXISTS(SELECT 1 FROM trading_storage.destination_deliveries WHERE '+unsettled+') AS pending')).rows[0];
 if(deliveries?.pending!==false)throw Error('Unsettled broker or destination delivery blocks handoff');
}
async function pgTransition(query,source,target,epoch,next,at){
 const result=await query("UPDATE trading_storage.authority_control SET active_authority=$1,authority_epoch=$2,writes_fenced=$3,updated_at=$4 WHERE singleton_id=1 AND active_authority=$5 AND authority_epoch=$6 AND writes_fenced=$7",[target,next,target==='d1',at,source,epoch,source==='d1']);
 if(Number(result.rowCount)!==1)throw Error('PostgreSQL authority compare-and-set failed');
}
async function d1Transition(db,source,target,epoch,next,at){
 const expectedFence=source==='d1'?0:1;
 const sourceProof=source==='d1'?"EXISTS(SELECT 1 FROM trading_standby_bootstrap WHERE authority_epoch=? AND table_index="+DIRTY_TABLES.length+" AND phase='candidate')":"EXISTS(SELECT 1 FROM "+marker+" WHERE singleton_id=1 AND active_authority='postgres' AND authority_epoch=?)";
 const statements=[
  db.prepare(ddl),
  db.prepare(guardSql(currentD1+' AND '+noD1Pending+' AND '+noLiveD1+' AND '+noUnsettledD1+' AND '+sourceProof)).bind(source,epoch,expectedFence,epoch),
  db.prepare("UPDATE trading_storage_control SET active_authority=?,authority_epoch=?,writes_fenced=?,updated_at=? WHERE singleton_id=1 AND active_authority=? AND authority_epoch=? AND writes_fenced=?").bind(target,next,target==='postgres'?1:0,at,source,epoch,expectedFence),
  db.prepare("INSERT INTO "+marker+"(singleton_id,authority_epoch,active_authority,updated_at) VALUES(1,?,?,?) ON CONFLICT(singleton_id) DO UPDATE SET authority_epoch=excluded.authority_epoch,active_authority=excluded.active_authority,updated_at=excluded.updated_at").bind(next,target,at)
 ];
 if(target==='d1'){
  // New epoch uses compact capture from its first write, not the old outbox.
  statements.push(db.prepare(guardSql("NOT EXISTS(SELECT 1 FROM trading_replication_journal WHERE direction='d1_to_postgres' AND authority_epoch=?) AND NOT EXISTS(SELECT 1 FROM trading_replication_counters WHERE direction='d1_to_postgres' AND authority_epoch=?)")).bind(next,next));
  statements.push(db.prepare("INSERT INTO trading_replication_checkpoints(consumer,direction,authority_epoch,last_sequence,updated_at) VALUES(?,'d1_to_postgres',?,0,?)").bind(RETIRED_HISTORY_CONSUMER,next,at));
  statements.push(db.prepare("INSERT INTO trading_standby_bootstrap(authority_epoch,table_index,phase) VALUES(?,?,'candidate')").bind(next,DIRTY_TABLES.length));
 }
 const results=await db.batch(statements);
 if(!Array.isArray(results)||results.length!==statements.length||results.some(x=>x.success===false)||Number(results[2]?.meta?.changes)!==1)throw Error('D1 authority compare-and-set failed');
}
export async function verifyCompactPostgresHandoff(db,epoch){
 if(!Number.isSafeInteger(epoch)||epoch<2)throw Error('Invalid compact PostgreSQL epoch');
 const control=await db.prepare(d1Control).first();
 if(!d1Matches(control,'postgres',epoch))throw Error('PostgreSQL handoff D1 fence not established');
 const exists=await db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name=?").bind(marker).first();
 if(!exists)throw Error('Verified compact handoff marker missing');
 const proof=await db.prepare("SELECT authority_epoch,active_authority FROM "+marker+" WHERE singleton_id=1").first();
 if(proof?.active_authority!=='postgres'||Number(proof.authority_epoch)!==epoch)throw Error('Verified compact handoff marker mismatch');
}
export async function executeCompactAuthorityHandoff({db,postgresAdmin,current,target,authorityEpoch,evidence,expectedDatabase='mkety',now=()=>new Date().toISOString()}){
 const plan=planTradingStorageSwitch({current,target,authorityEpoch,evidence});
 if(!['mkety','trading_ci'].includes(expectedDatabase))throw Error('Invalid handoff database');
 const epoch=plan.expectedEpoch,next=plan.nextEpoch,at=now();
 if(!d1Matches(await db.prepare(d1Control).first(),current,epoch))throw Error('D1 handoff authority mismatch');
 if(current==='d1'){
  // Hold the receiving PostgreSQL lock across the final D1 queue/fence CAS.
  // On any failure after D1 commits, do not try to unfence automatically.
  await postgresAdmin.transaction(async query=>{
   await pgGate(query,current,epoch,expectedDatabase);
   await d1Transition(db,current,target,epoch,next,at);
   await pgTransition(query,current,target,epoch,next,at);
  });
 }else{
  // Reverse order: commit the PostgreSQL source fence BEFORE activating D1.
  await postgresAdmin.transaction(async query=>{
   await pgGate(query,current,epoch,expectedDatabase);
   await verifyCompactPostgresHandoff(db,epoch);
   const d1Ready=await db.prepare('SELECT ('+noD1Pending+' AND '+noLiveD1+' AND '+noUnsettledD1+') AS ready').first();
   if(Number(d1Ready?.ready)!==1)throw Error('D1 return preflight blocked');
   await pgTransition(query,current,target,epoch,next,at);
  });
  await d1Transition(db,current,target,epoch,next,at);
 }
 const d=await db.prepare(d1Control).first(),p=(await postgresAdmin.query(pgControl)).rows[0];
 if(!d1Matches(d,target,next)||!pgMatches(p,target,next))throw Error('Compact authority handoff readback failed; keep consumers paused');
 return {activeAuthority:target,authorityEpoch:next,consumersResumed:false};
}
