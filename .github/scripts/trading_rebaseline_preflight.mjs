import {REBASELINE_TABLES,buildRebaselinePreflight} from '../../cloudflare-v2/src/persistence/trading_rebaseline_scope.js';
const account=process.env.CLOUDFLARE_ACCOUNT_ID,token=process.env.CLOUDFLARE_API_TOKEN;
const id='4f00d59a-3d90-4146-832d-36230d5648bb';
if(!/^[a-f0-9]{32}$/i.test(account||'')||!token)throw Error('Trading D1 credentials unavailable');
const endpoint='https://api.cloudflare.com/client/v4/accounts/'+account+'/d1/database/'+id;
async function call(path,sql){
 const r=await fetch(endpoint+path,{method:sql?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(sql?{body:JSON.stringify({sql})}:{}),signal:AbortSignal.timeout(30000)});
 const body=await r.json().catch(()=>null);
 if(!r.ok||body?.success!==true)throw Error('Trading D1 read failed: HTTP '+r.status);
 if(!sql)return body.result;
 const x=body.result?.[0];if(!x?.success||x.meta?.changed_db||Number(x.meta?.rows_written||0)>0)throw Error('Read-only query not verified');
 return x.results;
}
const identity=await call('');
if(identity.uuid!==id||identity.name!=='trading-staging')throw Error('Unexpected database');
const tables=(await call('/query',"SELECT name FROM sqlite_schema WHERE type='table'")).map(x=>x.name);
const control=(await call('/query','SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage_control WHERE singleton_id=1'))[0];
const counter=(await call('/query',"SELECT direction,authority_epoch,last_sequence FROM trading_replication_counters WHERE direction='d1_to_postgres' AND authority_epoch=1"))[0];
const checkpoint=(await call('/query',"SELECT consumer,direction,authority_epoch,last_sequence FROM trading_replication_checkpoints WHERE consumer='trading-passive-replica-v1' AND direction='d1_to_postgres' AND authority_epoch=1"))[0];
const counts={};
for(const t of REBASELINE_TABLES){const rows=await call('/query','SELECT COUNT(*) AS n FROM "'+t+'"');counts[t]=Number(rows[0]?.n);}
const report=buildRebaselinePreflight({tables,control,counter,checkpoint,counts});
console.log('Trading current-state baseline preflight (aggregate, not parity proof): '+JSON.stringify({...report,fileSize:identity.file_size}));

 // A one-time categorical inventory only; never print payloads, identifiers, or raw error details.
const operations=await call('/query',"SELECT stage,status,operation,COUNT(*) AS rows,SUM(length(CAST(details AS BLOB))) AS detail_bytes FROM operation_journal GROUP BY stage,status,operation ORDER BY rows DESC LIMIT 40");
console.log('Operation notice categories: '+JSON.stringify(operations));
const sampled=[];
const starts=[0,Math.max(0,Math.floor(report.sourceSequence/2)-5000),Math.max(0,report.sourceSequence-10000)];
for(const start of starts){const end=start+10000;const rows=await call('/query',"SELECT entity_type,COUNT(*) AS rows,SUM(length(CAST(payload_json AS BLOB))) AS payload_bytes FROM trading_replication_journal WHERE direction='d1_to_postgres' AND authority_epoch=1 AND sequence>"+start+" AND sequence<="+end+" GROUP BY entity_type ORDER BY payload_bytes DESC");sampled.push({start,end,rows})}
console.log('Bounded journal payload distribution: '+JSON.stringify(sampled));
