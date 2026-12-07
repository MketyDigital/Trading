import {DIRTY_TABLES,dirtyTableSpec} from './trading_dirty_keys.js';
import {installD1StandbyCapture,runD1StandbyBootstrapStep} from './trading_standby_bootstrap.js';
import {syncPostgresStandbyBatch} from './trading_standby_transfer.js';
import {createPostgresTradingDatabase} from './postgres_database.js';

export async function verifyPreparedStandbyTarget(postgresDatabase,epoch){
 return postgresDatabase.transaction(async query=>{
  const c=(await query('SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage.authority_control WHERE singleton_id=1 FOR UPDATE')).rows[0];
  if(c?.active_authority!=='d1'||Number(c.authority_epoch)!==epoch||c.writes_fenced!==true)throw Error('Standby target not fenced');
  const tables=DIRTY_TABLES.map(t=>dirtyTableSpec(t).target);
  const proof=(await query(`SELECT current_user='trading_replica_vpc' AS role_ok,
   current_database()='mkety' AS database_ok,
   NOT has_column_privilege(current_user,'trading_storage.authority_control','active_authority','UPDATE')
   AND NOT has_column_privilege(current_user,'trading_storage.authority_control','authority_epoch','UPDATE')
   AND NOT has_column_privilege(current_user,'trading_storage.authority_control','writes_fenced','UPDATE') AS restricted,
   (SELECT count(*)::integer FROM unnest($1::text[]) t(name) WHERE has_table_privilege(current_user,'trading_storage.'||name,'SELECT') AND has_table_privilege(current_user,'trading_storage.'||name,'INSERT') AND has_table_privilege(current_user,'trading_storage.'||name,'UPDATE') AND has_table_privilege(current_user,'trading_storage.'||name,'DELETE')) AS grants,
   (SELECT count(*)::integer FROM pg_trigger g JOIN pg_class c ON c.oid=g.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_proc p ON p.oid=g.tgfoid JOIN pg_namespace pn ON pn.oid=p.pronamespace WHERE n.nspname='trading_storage' AND c.relname=ANY($1::text[]) AND g.tgname='standby_dirty' AND g.tgenabled='O' AND NOT g.tgisinternal AND pn.nspname='trading_storage' AND p.proname='mark_standby_dirty') AS triggers`,[tables])).rows[0];
  if(!proof?.role_ok||!proof.database_ok||!proof.restricted||proof.grants!==tables.length||proof.triggers!==tables.length)throw Error('Standby target preparation incomplete');
  return true;
 });
}

const captureNames=DIRTY_TABLES.flatMap(t=>['insert','update','delete'].map(op=>'standby_dirty_'+t+'_'+op));
async function readCapture(db){
 const result=await db.prepare("SELECT name,type FROM sqlite_schema WHERE name IN ('trading_standby_dirty_keys','trading_standby_apply_guard','trading_standby_bootstrap') OR (type='trigger' AND name GLOB 'standby_dirty_*')").all();
 if(!Array.isArray(result?.results)||result.success===false)throw Error('Standby capture inventory failed');
 return new Map(result.results.map(r=>[r.name,r.type]));
}
function completeCapture(names){return ['trading_standby_dirty_keys','trading_standby_apply_guard','trading_standby_bootstrap'].every(t=>names.get(t)==='table')&&captureNames.every(t=>names.get(t)==='trigger')&&names.size===captureNames.length+3;}
export async function ensureD1CompactCapture({db,postgresDatabase,authorityEpoch}){
 const names=await readCapture(db);
 if(completeCapture(names)){
  const control=await db.prepare('SELECT phase FROM trading_standby_bootstrap WHERE authority_epoch=?').bind(authorityEpoch).first();
  if(!control)throw Error('Existing capture lacks bootstrap epoch');
  return {installed:false};
 }
 // Never silently repair a partial capture and assert that no mutation was missed.
 if(names.size!==0)throw Error('Partial standby capture requires fresh baseline');
 await verifyPreparedStandbyTarget(postgresDatabase,authorityEpoch);
 await installD1StandbyCapture({db,authorityEpoch});
 if(!completeCapture(await readCapture(db)))throw Error('Standby capture readback incomplete');
 return {installed:true};
}

export async function runCompactStandbyCycle({db,postgresDatabase,authorityEpoch,maxSteps=12,maxDurationMs=18000,now=Date.now}){
 if(!Number.isSafeInteger(maxSteps)||maxSteps<1||maxSteps>30||!Number.isSafeInteger(maxDurationMs)||maxDurationMs<1000||maxDurationMs>25000)throw Error('Invalid compact synchronization budget');
 const began=now();
 const capture=await ensureD1CompactCapture({db,postgresDatabase,authorityEpoch});
 let phase='seed',steps=0,selected=0,acknowledged=0;
 while(steps<maxSteps&&now()-began<maxDurationMs){
  const step=await runD1StandbyBootstrapStep({db,postgresDatabase,authorityEpoch});
  phase=step.phase;selected+=Number(step.selected||0);acknowledged+=Number(step.acknowledged||0);steps++;
  if(phase==='candidate'&&step.selected===0)break;
  if(phase==='seed'&&step.advanced===false)break;
 }
 const state=await db.prepare('SELECT phase,table_index FROM trading_standby_bootstrap WHERE authority_epoch=?').bind(authorityEpoch).first();
 const pending=await db.prepare('SELECT COUNT(*) AS n FROM trading_standby_dirty_keys WHERE authority_epoch=?').bind(authorityEpoch).first();
 return {ok:true,authority:'d1',direction:'d1_to_postgres',mode:'compact',phase:state.phase,tableIndex:Number(state.table_index),steps,selected,acknowledged,pending:Number(pending.n),captureInstalled:capture.installed,promotionReady:false};
}
export function createCompactStandbyRuntime(env,{authority,postgresDatabase:provided,ClientClass}={}){
 if(authority?.kind!=='d1'||env.TRADING_COMPACT_STANDBY_ENABLED!=='true')throw Error('Compact standby requires D1 primary and explicit enablement');
 let pg=provided;
 return {
 async run(){
  try{
   pg??=await createPostgresTradingDatabase(env.TRADING_PG,{ClientClass,lazy:true});
   return await runCompactStandbyCycle({db:env.DB,postgresDatabase:pg,authorityEpoch:authority.authorityEpoch});
  }catch(e){
   const code=String(e?.code||'');return {ok:false,authority:'d1',mode:'compact',reason:'COMPACT_STANDBY_SYNC_BLOCKED',code:/^[0-9A-Z]{5}$/.test(code)?code:'SAFETY_GATE',promotionReady:false};
  }
 },
 async close(){if(!provided&&pg)await pg.close();}
 };
}

/** Reverse direction is available only after a separately verified authority
 * handoff. Never resume the retired payload journal in compact mode. */
export async function runCompactReverseCycle({db,postgresDatabase,authorityEpoch,maxSteps=12,maxDurationMs=18000,now=Date.now}){
 if(!Number.isSafeInteger(authorityEpoch)||authorityEpoch<2||!Number.isSafeInteger(maxSteps)||maxSteps<1||maxSteps>30||!Number.isSafeInteger(maxDurationMs)||maxDurationMs<1000||maxDurationMs>25000)throw Error('Invalid reverse synchronization budget');
 const capture=await readCapture(db);
 if(!completeCapture(capture))throw Error('Reverse D1 capture incomplete');
 const began=now();let steps=0,selected=0,acknowledged=0;
 while(steps<maxSteps&&now()-began<maxDurationMs){
  const page=await syncPostgresStandbyBatch({db,postgresDatabase,authorityEpoch,limit:25});
  steps++;selected+=page.selected;acknowledged+=page.acknowledged;
  if(!page.selected||!page.acknowledged)break;
 }
 const result=await postgresDatabase.query('SELECT count(*)::integer n FROM trading_storage.standby_dirty_keys WHERE authority_epoch=$1',[authorityEpoch]);
 return {ok:true,authority:'postgres',direction:'postgres_to_d1',mode:'compact',steps,selected,acknowledged,pending:Number(result.rows[0].n),promotionReady:false};
}
export function createCompactReverseRuntime(env,{authority,postgresDatabase:provided,ClientClass}={}){
 if(authority?.kind!=='postgres'||env.TRADING_COMPACT_STANDBY_ENABLED!=='true')throw Error('Reverse compact standby requires explicit PostgreSQL authority');
 let pg=provided;
 return {
  async run(){
   try{pg??=await createPostgresTradingDatabase(env.TRADING_PG,{ClientClass,lazy:true});return await runCompactReverseCycle({db:env.DB,postgresDatabase:pg,authorityEpoch:authority.authorityEpoch});}
   catch(e){const code=String(e?.code||'');return {ok:false,authority:'postgres',mode:'compact',reason:'COMPACT_REVERSE_SYNC_BLOCKED',code:/^[0-9A-Z]{5}$/.test(code)?code:'SAFETY_GATE',promotionReady:false};}
  },
  async close(){if(!provided&&pg)await pg.close();}
 };
}
