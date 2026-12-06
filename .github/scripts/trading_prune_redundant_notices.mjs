import { REDUNDANT_NOTICE_SQL, AGED_DIAGNOSTIC_SQL, AGED_NO_ACTION_SQL } from '../../cloudflare-v2/src/operations/operation_retention_policy.js';
const account=process.env.CLOUDFLARE_ACCOUNT_ID,token=process.env.CLOUDFLARE_API_TOKEN,id='4f00d59a-3d90-4146-832d-36230d5648bb';
if(!/^[a-f0-9]{32}$/i.test(account||'')||!token)throw Error('Trading D1 credentials unavailable');
const endpoint='https://api.cloudflare.com/client/v4/accounts/'+account+'/d1/database/'+id;
async function call(sql,params=[]){
 const response=await fetch(endpoint+(sql?'/query':''),{method:sql?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(sql?{body:JSON.stringify({sql,params})}:{}),signal:AbortSignal.timeout(25000)});
 const body=await response.json().catch(()=>null);
 if(!response.ok||body?.success!==true)throw Error('Trading D1 request failed HTTP '+response.status+'; no automatic retry');
 const result=sql?body.result?.[0]:body.result;
 if(sql&&!result?.success)throw Error('Trading D1 statement failed');
 return result;
}
const identity=await call();
if(identity?.uuid!==id||identity?.name!=='trading-staging')throw Error('Unexpected D1 identity');
const control=(await call('SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage_control WHERE singleton_id=1')).results[0];
if(control?.active_authority!=='d1'||Number(control.authority_epoch)!==1||Number(control.writes_fenced)!==0)throw Error('Unexpected authority');
const references=(await call("SELECT name FROM sqlite_schema WHERE type IN ('table','trigger') AND name<>'operation_journal' AND instr(lower(coalesce(sql,'')),'operation_journal')>0")).results;
if(references.length)throw Error('Unexpected live operation journal dependency; review before pruning');
const apply=process.env.TRADING_NOTICE_PRUNE_MODE==='apply';
const cutoff=new Date(Date.now()-7*86400000).toISOString();
const high=Number((await call('SELECT COALESCE(MAX(rowid),0) AS high FROM operation_journal')).results[0]?.high);
if(!Number.isSafeInteger(high)||high<0)throw Error('Invalid rowid watermark');
const settled=`EXISTS(SELECT 1 FROM trading_events e WHERE e.id=operation_journal.trading_event_id AND e.workspace_id=operation_journal.workspace_id AND e.processing_status IN ('READY','MANAGEMENT','NO_ACTION'))
 AND NOT EXISTS(SELECT 1 FROM destination_deliveries d WHERE d.workspace_id=operation_journal.workspace_id AND d.trading_event_id=operation_journal.trading_event_id AND (d.status NOT IN ('SUCCEEDED','FAILED') OR COALESCE(d.failure_class,'')='STATE_BINDING_PENDING'))
 AND NOT EXISTS(SELECT 1 FROM position_groups g JOIN position_legs l ON l.position_group_id=g.id WHERE g.workspace_id=operation_journal.workspace_id AND l.status NOT IN ('CLOSED','CANCELLED','FAILED','SUPERSEDED') AND (g.source_event_id=operation_journal.trading_event_id OR EXISTS(SELECT 1 FROM json_each(g.source_event_ids) WHERE value=operation_journal.trading_event_id)))`;
const predicate="("+REDUNDANT_NOTICE_SQL+" OR ((("+AGED_DIAGNOSTIC_SQL+") OR ("+AGED_NO_ACTION_SQL+")) AND ("+settled+")))"+" AND observed_at<? AND EXISTS(SELECT 1 FROM trading_events e WHERE e.id=operation_journal.trading_event_id AND e.workspace_id=operation_journal.workspace_id)";
const report={mode:apply?'apply':'preview',cutoff,high,examined:0,eligible:0,removed:0,before:identity.file_size};
let cursor=0;
for(let page=0;cursor<high&&page<200;page++){
 const next=(await call('SELECT MAX(rowid) AS last,COUNT(*) AS count FROM (SELECT rowid FROM operation_journal WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT 1000)',[String(cursor),String(high)])).results[0];
 if(!next?.count){cursor=high;break}
 const last=Number(next.last);if(!Number.isSafeInteger(last)||last<=cursor||last>high)throw Error('Invalid scan boundary');
 const params=[String(cursor),String(last),cutoff];
 const eligible=Number((await call('SELECT COUNT(*) AS n FROM operation_journal WHERE rowid>? AND rowid<=? AND '+predicate,params)).results[0]?.n);
 if(!Number.isSafeInteger(eligible)||eligible<0||eligible>1000)throw Error('Invalid candidate count');
 report.examined+=Number(next.count);report.eligible+=eligible;
 if(apply&&eligible){
  const result=await call("DELETE FROM operation_journal WHERE rowid>? AND rowid<=? AND "+predicate+" AND EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=1 AND writes_fenced=0)",params);
  const removed=Number(result.meta?.changes);if(!Number.isSafeInteger(removed)||removed<0||removed>eligible)throw Error('Unexpected mutation count');
  const remaining=Number((await call('SELECT COUNT(*) AS n FROM operation_journal WHERE rowid>? AND rowid<=? AND '+predicate,params)).results[0]?.n);
  if(remaining!==0)throw Error('Prune readback incomplete; inspect before retry');
  report.removed+=removed;
 }
 cursor=last;
}
report.complete=cursor>=high;
report.after=(await call()).file_size;
console.log('Trading redundant notices prune (aggregate only): '+JSON.stringify(report));
