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
