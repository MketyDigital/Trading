import fs from 'node:fs';
import {randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
const {CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:token,GITHUB_RUN_ID:runId}=process.env;
const d1='4f00d59a-3d90-4146-832d-36230d5648bb',hd='23f3d235f6ee4582924d666cf03baa8c';
if(!/^[a-f0-9]{32}$/i.test(account||'')||!token||!/^\d+$/.test(runId||''))throw Error('Protected inputs unavailable');
const base='https://api.cloudflare.com/client/v4/accounts/'+account,name='trading-compact-standby-seed-'+runId,temp=resolve('cloudflare-v2/.'+name);
let attempted=false,stage='inventory',report={ok:false,cleanup:'not_created'};
async function api(path,method='GET'){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(30000)});const body=await r.json();if(!r.ok||body.success!==true)throw Error('Cloudflare HTTP '+r.status);return body.result;}
try{
 const settings=await api('/workers/scripts/mkety-copier-engine/settings');
 if(!settings.bindings?.some(x=>x.name==='DB'&&x.type==='d1'&&x.id===d1)||!settings.bindings.some(x=>x.name==='TRADING_PG'&&x.type==='hyperdrive'&&x.id===hd))throw Error('Production binding mismatch');
 if(!settings.bindings.some(x=>x.name==='TRADING_COMPACT_STANDBY_ENABLED'&&x.text==='true')||!settings.bindings.some(x=>x.name==='TRADING_STORAGE_AUTHORITY'&&x.text==='d1')||!settings.bindings.some(x=>x.name==='TRADING_STORAGE_AUTHORITY_EPOCH'&&x.text==='1'))throw Error('Compact standby deployment not enabled');
 const db=await api('/d1/database/'+d1),pg=await api('/hyperdrive/configs/'+hd),sub=await api('/workers/subdomain');
 if(db.uuid!==d1||db.name!=='trading-staging'||pg.id!==hd||pg.origin?.database!=='mkety'||pg.origin?.user!=='trading_replica_vpc'||pg.caching?.disabled!==true||!/^[a-z0-9-]+$/.test(sub?.subdomain||''))throw Error('Resource identity mismatch');
 const secret=randomBytes(32).toString('hex');console.log('::add-mask::'+secret);
 fs.mkdirSync(temp,{mode:0o700});fs.copyFileSync('.github/scripts/trading_compact_standby_bootstrap_worker.mjs',resolve(temp,'worker.mjs'));
 const config=resolve(temp,'wrangler.json'),secrets=resolve(temp,'secrets.json');
 fs.writeFileSync(config,JSON.stringify({name,main:'./worker.mjs',compatibility_date:'2024-09-23',compatibility_flags:['nodejs_compat'],workers_dev:true,preview_urls:false,d1_databases:[{binding:'DB',database_name:db.name,database_id:d1}],hyperdrive:[{binding:'TRADING_PG',id:hd}]}),{mode:0o600});
 fs.writeFileSync(secrets,JSON.stringify({PROBE_TOKEN:secret}),{mode:0o600});
 stage='deployment';attempted=true;
 const result=spawnSync('npx',['--no-install','wrangler','deploy','--config',config,'--secrets-file',secrets],{cwd:'cloudflare-v2',encoding:'utf8',timeout:120000,stdio:['ignore','pipe','pipe']});
 if(result.status!==0)throw Error('Temporary probe deployment failed');
 fs.unlinkSync(secrets);stage='compact_bootstrap';
 const start=Date.now();let cycles=0,totalAcknowledged=0,totalSelected=0,last=null,startupFailures=0;
 while(cycles<160&&Date.now()-start<25*60*1000){
  const response=await fetch('https://'+name+'.'+sub.subdomain+'.workers.dev',{method:'POST',headers:{Authorization:'Bearer '+secret},redirect:'error',signal:AbortSignal.timeout(90000)});
  if(!response.ok){
   if(cycles===0&&[404,502,503,504].includes(response.status)&&startupFailures++<7){await new Promise(r=>setTimeout(r,4000));continue;}
   throw Error('Probe HTTP '+response.status);
  }
  const result=await response.json();
  if(result.ok!==true){report.blocked={code:/^[A-Z0-9_]{1,40}$/.test(result.code||'')?result.code:'UNKNOWN'};throw Error('Compact bootstrap blocked');}
  if(!['seed','drain','candidate'].includes(result.phase)||result.promotionReady!==false||!['pending','selected','acknowledged','tableIndex','steps'].every(k=>Number.isSafeInteger(result[k])&&result[k]>=0))throw Error('Invalid compact bootstrap response');
  cycles++;totalAcknowledged+=result.acknowledged;totalSelected+=result.selected;last={phase:result.phase,pending:result.pending,tableIndex:result.tableIndex};
  report.progress={cycles,totalAcknowledged,totalSelected,...last};
  console.log('Compact standby progress: '+JSON.stringify(report.progress));
  if(result.phase==='candidate'&&result.pending===0)break;
  await new Promise(r=>setTimeout(r,1000));
 }
 report={...report,ok:!!last&&last.phase==='candidate'&&last.pending===0,baselineCandidate:!!last&&last.phase==='candidate',promotionReady:false};
 if(!report.ok)throw Error('Bounded baseline run incomplete');
}catch(e){report.stage=stage;report.failure=/^(Cloudflare HTTP \d+|Probe HTTP \d+|[A-Za-z ]{1,80})$/.test(e.message)?e.message:'Probe failed';}
finally{if(attempted){try{await api('/workers/scripts/'+name,'DELETE');report.cleanup='deleted';}catch{report.cleanup='unconfirmed';}}fs.rmSync(temp,{recursive:true,force:true});console.log('Trading compact standby bootstrap result: '+JSON.stringify(report));}
if(!report.ok||report.cleanup!=='deleted')process.exitCode=1;
