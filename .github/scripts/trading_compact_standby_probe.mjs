import fs from 'node:fs';
import {randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {readTradingQueue,tradingQueueSummary} from './trading_switch_queue_control.mjs';
const {CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:token,GITHUB_RUN_ID:runId}=process.env;
const d1='4f00d59a-3d90-4146-832d-36230d5648bb',hd='23f3d235f6ee4582924d666cf03baa8c';
if(!/^[a-f0-9]{32}$/i.test(account||'')||!token||!/^\d+$/.test(runId||''))throw Error('Protected inputs unavailable');
const base='https://api.cloudflare.com/client/v4/accounts/'+account,name='trading-compact-standby-proof-'+runId,temp=resolve('cloudflare-v2/.'+name);
let attempted=false,stage='inventory',report={ok:false,cleanup:'not_created'};
async function api(path,method='GET',payload){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+token,...(payload===undefined?{}:{'Content-Type':'application/json'})},...(payload===undefined?{}:{body:JSON.stringify(payload)}),redirect:'error',signal:AbortSignal.timeout(30000)});const body=await r.json();if(!r.ok||body.success!==true)throw Error('Cloudflare HTTP '+r.status);return body.result;}
try{
 const settings=await api('/workers/scripts/mkety-copier-engine/settings');
 if(!settings.bindings?.some(x=>x.name==='DB'&&x.type==='d1'&&x.id===d1)||!settings.bindings.some(x=>x.name==='TRADING_PG'&&x.type==='hyperdrive'&&x.id===hd))throw Error('Production binding mismatch');
 // Targeted production channel trace; no raw messages, account IDs, or credentials.
 stage='channel_trace';
 const channel='-1002418108874';
 const queries=[
 {name:'source_and_feed',sql:`WITH candidates AS (
 SELECT s.id,s.workspace_id,s.provider_type,s.is_active,s.updated_at,
 CASE WHEN s.provider_type='external_mtproto' AND COALESCE(json_extract(s.config,'$.chat_acceptance_mode'),'allowlist')='all_visible' THEN 1
 WHEN EXISTS(SELECT 1 FROM json_each(CASE WHEN s.provider_type='external_mtproto' THEN json_extract(s.config,'$.allowed_chat_ids') ELSE COALESCE(json_extract(s.config,'$.allowed_chat_ids'),json_extract(s.config,'$.chat_ids')) END) j WHERE trim(CAST(j.value AS TEXT))=?) THEN 1 ELSE 0 END AS allowed
 FROM source_connections s WHERE s.source_family='telegram'
 ), selected AS (SELECT c.*, f.id AS feed_id,f.is_active AS feed_active,f.updated_at AS feed_updated FROM candidates c LEFT JOIN source_feeds f ON f.workspace_id=c.workspace_id AND f.source_connection_id=c.id AND f.provider_feed_id=? WHERE c.allowed=1 OR f.id IS NOT NULL)
 SELECT ROW_NUMBER() OVER(ORDER BY workspace_id,id) AS source_slot,provider_type,is_active AS source_active,allowed,CASE WHEN feed_id IS NULL THEN 0 ELSE 1 END AS feed_exists,feed_active,updated_at,feed_updated FROM selected LIMIT 30`,params:[channel,channel]},
 {name:'broker_route_comparison',sql:`WITH target AS (SELECT id,workspace_id,source_connection_id FROM source_feeds WHERE provider_feed_id=?),
 pairs AS (SELECT DISTINCT t.workspace_id,t.source_connection_id,r.destination_id FROM target t JOIN source_destination_routes r ON r.workspace_id=t.workspace_id AND r.source_connection_id=t.source_connection_id JOIN trading_destinations d ON d.id=r.destination_id AND d.workspace_id=r.workspace_id WHERE d.destination_type='broker_account'),
 pair_slots AS (SELECT *,ROW_NUMBER() OVER(ORDER BY workspace_id,source_connection_id,destination_id) AS route_slot FROM pairs)
 SELECT p.route_slot,CASE WHEN r.source_feed_id IS NULL THEN 'DEFAULT' WHEN f.provider_feed_id=? THEN 'TARGET' ELSE 'OTHER' END AS channel_role,r.is_active AS route_active,f.is_active AS feed_active,d.is_active AS destination_active,
 CASE WHEN a.id IS NULL THEN 0 ELSE 1 END AS account_resolved,a.platform,a.environment,a.is_active AS account_active,a.execution_enabled,a.live_execution_enabled,
 COUNT(*) AS route_rows,MAX(r.updated_at) AS route_updated
 FROM pair_slots p JOIN source_destination_routes r ON r.workspace_id=p.workspace_id AND r.source_connection_id=p.source_connection_id AND r.destination_id=p.destination_id
 JOIN trading_destinations d ON d.workspace_id=p.workspace_id AND d.id=p.destination_id
 LEFT JOIN source_feeds f ON f.workspace_id=r.workspace_id AND f.id=r.source_feed_id
 LEFT JOIN trade_accounts a ON a.workspace_id=d.workspace_id AND a.id=CASE WHEN d.destination_ref LIKE 'trade-account:%' THEN substr(d.destination_ref,15) ELSE d.destination_ref END
 GROUP BY p.route_slot,channel_role,route_active,feed_active,destination_active,account_resolved,a.platform,a.environment,account_active,a.execution_enabled,a.live_execution_enabled ORDER BY p.route_slot,channel_role LIMIT 80`,params:[channel,channel]},
 {name:'recent_ingress_and_execution',sql:`WITH target AS (SELECT DISTINCT workspace_id,source_connection_id FROM source_feeds WHERE provider_feed_id=? UNION SELECT s.workspace_id,s.id FROM source_connections s WHERE EXISTS(SELECT 1 FROM json_each(COALESCE(json_extract(s.config,'$.allowed_chat_ids'),json_extract(s.config,'$.chat_ids'))) j WHERE trim(CAST(j.value AS TEXT))=?)),
 recent AS (SELECT e.id,e.workspace_id,e.external_event_id,e.received_at,e.processing_status,
 CASE WHEN CAST(COALESCE(json_extract(e.metadata,'$.native_identity.chat_id'),json_extract(e.metadata,'$.nativeIdentity.chatId'),json_extract(e.metadata,'$.telegram_chat_id'),json_extract(e.metadata,'$.chat_id'),e.source_external_id) AS TEXT)=? OR e.external_event_id LIKE 'telegram:'||?||':%' THEN 'TARGET' ELSE 'OTHER' END AS channel_role
 FROM target t JOIN trading_events e ON e.workspace_id=t.workspace_id AND e.source_connection_id=t.source_connection_id WHERE julianday(e.received_at)>=julianday('now','-24 hours') ORDER BY e.received_at DESC LIMIT 1000),
 outcomes AS (SELECT e.*, (SELECT COUNT(*) FROM destination_deliveries d WHERE d.workspace_id=e.workspace_id AND d.trading_event_id=e.id AND d.destination_type IN ('mt5','ctrader','broker_account')) AS broker_deliveries,
 (SELECT COUNT(*) FROM destination_deliveries d WHERE d.workspace_id=e.workspace_id AND d.trading_event_id=e.id AND d.destination_type IN ('mt5','ctrader','broker_account') AND d.status='SUCCEEDED') AS broker_success,
 (SELECT COUNT(*) FROM position_groups g WHERE g.workspace_id=e.workspace_id AND (g.source_event_id=e.id OR EXISTS(SELECT 1 FROM json_each(COALESCE(g.source_event_ids,'[]')) j WHERE j.value=e.external_event_id OR j.value=e.id))) AS linked_groups FROM recent e)
 SELECT channel_role,processing_status,COUNT(*) AS events,MAX(received_at) AS newest,SUM(broker_deliveries) AS broker_deliveries,SUM(broker_success) AS broker_success,SUM(linked_groups) AS linked_groups FROM outcomes GROUP BY channel_role,processing_status ORDER BY channel_role,processing_status`,params:[channel,channel,channel,channel]}
 ];
 try{
  const result=await api('/d1/database/'+d1+'/query','POST',{batch:queries.map(({sql,params})=>({sql,params}))});
  if(!Array.isArray(result)||result.length!==queries.length||result.some(x=>x.success!==true||!Array.isArray(x.results)||Number(x.meta?.rows_written||0)!==0))throw Error('Channel trace result invalid');
  console.log('Target channel read-only trace: '+JSON.stringify({channel,windowHours:24,results:Object.fromEntries(queries.map((q,i)=>[q.name,result[i].results])),rowsWritten:0}));
 }catch(e){console.log('Target channel read-only trace unavailable: '+(/^(Cloudflare HTTP \d{3}|Channel trace result invalid)$/.test(e.message)?e.message:'QUERY_FAILED'));}
 stage='inventory';
 const db=await api('/d1/database/'+d1),pg=await api('/hyperdrive/configs/'+hd),sub=await api('/workers/subdomain');
 if(db.uuid!==d1||db.name!=='trading-staging'||pg.id!==hd||pg.origin?.database!=='mkety'||pg.origin?.user!=='trading_replica_vpc'||pg.caching?.disabled!==true||!/^[a-z0-9-]+$/.test(sub?.subdomain||''))throw Error('Resource identity mismatch');
 const secret=randomBytes(32).toString('hex');console.log('::add-mask::'+secret);
 fs.mkdirSync(temp,{mode:0o700});fs.copyFileSync('.github/scripts/trading_compact_standby_probe_worker.mjs',resolve(temp,'worker.mjs'));
 const config=resolve(temp,'wrangler.json'),secrets=resolve(temp,'secrets.json');
 fs.writeFileSync(config,JSON.stringify({name,main:'./worker.mjs',compatibility_date:'2024-09-23',compatibility_flags:['nodejs_compat'],workers_dev:true,preview_urls:false,d1_databases:[{binding:'DB',database_name:db.name,database_id:d1}],hyperdrive:[{binding:'TRADING_PG',id:hd}]}),{mode:0o600});
 fs.writeFileSync(secrets,JSON.stringify({PROBE_TOKEN:secret}),{mode:0o600});
 stage='deployment';attempted=true;
 const result=spawnSync('npx',['--no-install','wrangler','deploy','--config',config,'--secrets-file',secrets],{cwd:'cloudflare-v2',encoding:'utf8',timeout:120000,stdio:['ignore','pipe','pipe']});
 if(result.status!==0)throw Error('Temporary probe deployment failed');
 fs.unlinkSync(secrets);stage='read_only_probe';
 let proof=null,lastStatus=0;
 for(let i=0;i<8;i++){
  const response=await fetch('https://'+name+'.'+sub.subdomain+'.workers.dev',{method:'POST',headers:{Authorization:'Bearer '+secret},redirect:'error',signal:AbortSignal.timeout(40000)});
  lastStatus=response.status;
  if(response.ok){proof=await response.json();if(proof?.ok===true||!['08006','08001','UNKNOWN'].includes(proof?.code))break;}
  else if(![404,502,503,504].includes(response.status))break;
  console.log('Temporary standby probe startup/connection retry: '+(i+1)+'/8');
  if(i<7)await new Promise(resolve=>setTimeout(resolve,4000));
 }
 if(!proof)throw Error('Probe HTTP '+lastStatus);
 if(proof.ok!==true){report.probe={stage:String(proof.stage||'unknown'),code:String(proof.code||'unknown')};throw Error('Standby proof failed');}
 report={...report,...proof,fileSize:db.file_size,ok:true};
 try{report.sourceQueue=tradingQueueSummary(await readTradingQueue(api));}catch(e){report.sourceQueue={verified:false,reason:'QUEUE_PROOF_UNAVAILABLE',detail:/^(Cloudflare HTTP \d{3}|Trading queue [A-Za-z ]{1,80}|Unexpected Trading queue [A-Za-z ]{1,80})$/.test(e.message)?e.message:'UNEXPECTED_QUEUE_RESPONSE'};}
 // Diagnose queue identity without publishing IDs, unknown script names, or secrets.
 if(report.sourceQueue?.verified===false){
  try{
   const matches=await api('/queues?name=mkety-trading-source-events');
   const exact=Array.isArray(matches)?matches.filter(q=>q.queue_name==='mkety-trading-source-events'):[];
   if(exact.length===1&&/^[a-f0-9]{32}$/i.test(exact[0].queue_id||'')){
    const q=await api('/queues/'+exact[0].queue_id);
    const consumers=Array.isArray(q.consumers)?q.consumers:[];
    const producers=Array.isArray(q.producers)?q.producers:[];
    report.queueIdentityDiagnostics={
     consumerCount:consumers.length,reportedConsumerCount:Number.isSafeInteger(q.consumers_total_count)?q.consumers_total_count:null,
     consumers:consumers.map(c=>({workerType:c.type==='worker',scriptMatches:c.script_name==='mkety-copier-engine',scriptNamePresent:typeof c.script_name==='string',dlqMatches:c.dead_letter_queue==='mkety-trading-source-events-dlq',dlqPresent:typeof c.dead_letter_queue==='string'&&c.dead_letter_queue.length>0,consumerIdValid:/^[a-f0-9]{32}$/i.test(c.consumer_id||'')})),
     producerCount:producers.length,reportedProducerCount:Number.isSafeInteger(q.producers_total_count)?q.producers_total_count:null,
     producers:producers.map(p=>({workerType:p.type==='worker',scriptMatches:p.script==='mkety-copier-engine'})),
     paused:typeof q.settings?.delivery_paused==='boolean'?q.settings.delivery_paused:null,
     retentionSeconds:Number.isSafeInteger(q.settings?.message_retention_period)?q.settings.message_retention_period:null
    };
   }else report.queueIdentityDiagnostics={exactQueueCount:exact.length};
  }catch{report.queueIdentityDiagnostics={available:false};}
 }
}catch(e){report.stage=stage;report.failure=/^(Cloudflare HTTP \d+|Probe HTTP \d+|[A-Za-z ]{1,80})$/.test(e.message)?e.message:'Probe failed';}
finally{if(attempted){try{await api('/workers/scripts/'+name,'DELETE');report.cleanup='deleted';}catch{report.cleanup='unconfirmed';}}fs.rmSync(temp,{recursive:true,force:true});console.log('Trading compact standby production proof: '+JSON.stringify(report));}
if(!report.ok||report.cleanup!=='deleted')process.exitCode=1;
