import {RETIRED_HISTORY_CONSUMER,retiredHistoryExistsSql} from '../../cloudflare-v2/src/persistence/d1_history_retirement.js';
import {IN_FLIGHT_GRACE_MS,RETENTION_STEPS,historyMutationSql,historyCandidateSql} from '../../cloudflare-v2/src/persistence/trading_five_day_retention.js';
const account=process.env.CLOUDFLARE_ACCOUNT_ID,token=process.env.CLOUDFLARE_API_TOKEN,id='4f00d59a-3d90-4146-832d-36230d5648bb';
if(!/^[a-f0-9]{32}$/i.test(account||'')||!token)throw Error('Trading credentials unavailable');
const root='https://api.cloudflare.com/client/v4/accounts/'+account,endpoint='/d1/database/'+id;
async function api(path,sql,params=[]){
 const response=await fetch(root+path,{method:sql?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(sql?{body:JSON.stringify({sql,params})}:{}),signal:AbortSignal.timeout(29000)});
 const body=await response.json().catch(()=>null);
 if(!response.ok||body?.success!==true)throw Error('Trading API request failed HTTP '+response.status+'; no automatic retries');
 const result=sql?body.result?.[0]:body.result;if(sql&&!result?.success)throw Error('Trading SQL statement failed');return result;
}
const q=(sql,params=[])=>api(endpoint+'/query',sql,params);
const one=async(sql,params=[]) => (await q(sql,params)).results[0];
const identity=await api(endpoint);
if(identity.uuid!==id||identity.name!=='trading-staging')throw Error('Unexpected D1 identity');
const control=await one('SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage_control WHERE singleton_id=1');
if(control?.active_authority!=='d1'||Number(control.authority_epoch)!==1||Number(control.writes_fenced)!==0)throw Error('Unexpected authority');
const worker=await api('/workers/scripts/mkety-copier-engine/settings');
const bindings=worker?.bindings||[];
if(!bindings.some(x=>x.name==='DB'&&x.type==='d1'&&x.id===id)||!bindings.some(x=>x.name==='TRADING_STORAGE_AUTHORITY'&&x.text==='d1')||!bindings.some(x=>x.name==='TRADING_D1_HISTORY_RETIREMENT_CAPABLE'&&x.text==='true')||!bindings.some(x=>x.name==='TRADING_PERSIST_OPERATION_LOGS'&&x.text==='false'))throw Error('Verified retirement-aware production Worker required');
// Fail closed if a later schema adds a dependency on the logs being removed.
const dependencies=(await q("SELECT name FROM sqlite_schema WHERE type IN ('table','trigger') AND name NOT IN ('operation_journal','trading_replication_journal') AND (instr(lower(coalesce(sql,'')),'references operation_journal')>0 OR instr(lower(coalesce(sql,'')),'references \"operation_journal\"')>0 OR instr(lower(coalesce(sql,'')),'references trading_replication_journal')>0 OR instr(lower(coalesce(sql,'')),'references \"trading_replication_journal\"')>0 OR (type='trigger' AND (instr(lower(coalesce(sql,'')),'operation_journal')>0 OR instr(lower(coalesce(sql,'')),'trading_replication_journal')>0)))")).results;
if(dependencies.length)throw Error('Unexpected dependency on disposable logs');
const mode=process.env.TRADING_HISTORY_MODE;
if(!['activate','maintain','preview'].includes(mode))throw Error('Explicit retention mode required');
const apply=mode!=='preview';
const auth="EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=1 AND writes_fenced=0)";
const marker=retiredHistoryExistsSql(1);
const getMarker=()=>one("SELECT last_sequence,updated_at FROM trading_replication_checkpoints WHERE consumer=? AND direction='d1_to_postgres' AND authority_epoch=1",[RETIRED_HISTORY_CONSUMER]);
const now=new Date().toISOString(),cutoff=new Date(Date.now()-IN_FLIGHT_GRACE_MS).toISOString();
let retired=await getMarker();
if(!retired&&mode==='activate'){
 // This distinct consumer is a retirement watermark, never the real replica
 // checkpoint. The live replica is explicitly invalid, not declared current.
 await q("INSERT INTO trading_replication_checkpoints(consumer,direction,authority_epoch,last_sequence,updated_at) SELECT ?,'d1_to_postgres',1,last_sequence,? FROM trading_replication_counters WHERE direction='d1_to_postgres' AND authority_epoch=1 AND "+auth+" ON CONFLICT(consumer,direction,authority_epoch) DO NOTHING",[RETIRED_HISTORY_CONSUMER,now]);
 retired=await getMarker();
}
if(apply&&!retired)throw Error('No authorized history retirement marker');
const through=Number(retired?.last_sequence||0);
if(!Number.isSafeInteger(through)||through<0)throw Error('Invalid retired watermark');
const report={mode,cutoff,retiredThrough:through,before:identity.file_size,journalDeleted:0,expiredClaims:0,domain:{}};
// Clear the diagnostics first so the main storage sweep cannot delay their removal.
if(apply){const step=RETENTION_STEPS[0];const hi=Number((await one('SELECT COALESCE(MAX(rowid),0) AS n FROM operation_journal')).n);if(!Number.isSafeInteger(hi)||hi<0)throw Error('Invalid diagnostic watermark');let removed=0;for(let cursor=0;cursor<hi;cursor+=5000){const x=await q(historyMutationSql(step),[cutoff,cursor,Math.min(cursor+5000,hi)]);const n=Number(x.meta?.changes);if(!Number.isSafeInteger(n)||n<0||n>5000)throw Error('Unexpected diagnostic mutation count');removed+=n;}const remaining=Number((await one('SELECT COUNT(*) AS n FROM operation_journal')).n);report.domain.operation_journal={action:'delete',changed:removed,remaining};console.log('Operation logs removed: '+JSON.stringify(report.domain.operation_journal));}
if(apply){
 // The journal is independent of genuine domain tables. Preserve all new
 // repair claims until they expire; never reset the sequence counter.
 await q("UPDATE trading_replication_health SET last_error_code='PASSIVE_REBASELINE_REQUIRED',last_error_at=?,updated_at=? WHERE consumer='trading-passive-replica-v1' AND direction='d1_to_postgres' AND authority_epoch=1 AND "+auth+" AND "+marker,[now,now]);
 const min=Number((await one("SELECT COALESCE(MIN(sequence),0) AS n FROM trading_replication_journal WHERE direction='d1_to_postgres' AND authority_epoch=1 AND sequence<=?",[through])).n);
 let cursor=min?min-1:through,chunk=1000;
 while(cursor<through){
  const end=Math.min(cursor+chunk,through);
  const start=Date.now();
  const result=await q("DELETE FROM trading_replication_journal WHERE direction='d1_to_postgres' AND authority_epoch=1 AND sequence>? AND sequence<=? AND "+auth+" AND "+marker,[cursor,end]);
  const changes=Number(result.meta?.changes);if(!Number.isSafeInteger(changes)||changes<0||changes>end-cursor)throw Error('Unexpected journal mutation count');
  report.journalDeleted+=changes;cursor=end;
  // Bounded, serial deletion adapts to D1 timing; never use TRUNCATE or VACUUM.
  const elapsed=Date.now()-start;
  if(elapsed<1200)chunk=Math.min(10000,chunk*2);else if(elapsed>5000)chunk=Math.max(1000,Math.floor(chunk/2));
  if(cursor===through||Math.floor(cursor/250000)!==Math.floor((cursor-chunk)/250000))console.log('Retired journal progress: '+JSON.stringify({through,cursor,removed:report.journalDeleted}));
 }
 const left=Number((await one("SELECT COUNT(*) AS n FROM trading_replication_journal WHERE direction='d1_to_postgres' AND authority_epoch=1 AND sequence<=?",[through])).n);
 if(left!==0)throw Error('Retired journal readback incomplete');
 // Expire finished repair claims after the in-flight exclusion.
 const claimResult=await q("DELETE FROM trading_replication_journal WHERE direction='d1_to_postgres' AND authority_epoch=1 AND sequence>? AND julianday(created_at)<julianday(?) AND json_extract(payload_json,'$[0]')='mkety-trading-journal:receipt:v1' AND "+auth+" AND "+marker,[through,cutoff]);
 report.expiredClaims=Number(claimResult.meta?.changes||0);
 // Historical quarantine notices are no longer actionable after retirement.
 await q("DELETE FROM trading_replication_quarantine WHERE direction='d1_to_postgres' AND authority_epoch=1 AND sequence<=? AND "+auth+" AND "+marker,[through]);
}
for(const step of RETENTION_STEPS){
 if(apply&&step.table==='operation_journal')continue;
 const hi=Number((await one('SELECT COALESCE(MAX(rowid),0) AS n FROM '+step.table)).n);if(!Number.isSafeInteger(hi)||hi<0)throw Error('Invalid history range');
 let cursor=0,changed=0,eligible=0;
 while(cursor<hi){
  const last=Math.min(cursor+1000,hi),params=[cutoff,cursor,last];
  if(apply){const x=await q(historyMutationSql(step),params);const n=Number(x.meta?.changes);if(!Number.isSafeInteger(n)||n<0||n>1000)throw Error('Unexpected history mutation count');changed+=n;}
  else{const n=Number((await one(historyCandidateSql(step),params)).n);if(!Number.isSafeInteger(n)||n<0||n>1000)throw Error('Invalid history candidate count');eligible+=n;}
  cursor=last;
 }
 report.domain[step.table]={action:step.action,changed,eligible:apply?undefined:eligible};
 console.log('History table result: '+JSON.stringify({table:step.table,...report.domain[step.table]}));
}
report.after=(await api(endpoint)).file_size;
report.complete=true;
console.log('Trading minimal retention result: '+JSON.stringify(report));
