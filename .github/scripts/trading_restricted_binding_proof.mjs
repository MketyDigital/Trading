import fs from 'node:fs';
import {randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {assertRestrictedBinding} from './trading_restricted_binding_gate.mjs';
const {CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:token,GITHUB_RUN_ID:runId}=process.env;
if(!/^[a-f0-9]{32}$/i.test(account||'')||!token||!/^\d+$/.test(runId||''))throw Error('protected inputs unavailable');
const base='https://api.cloudflare.com/client/v4/accounts/'+account;
const name='trading-restricted-binding-proof-'+runId;
const temp=resolve('cloudflare-v2/.'+name);
let attempted=false,stage='inventory',candidate=null;
const report={ok:false,cleanup:'not_created',productionBindingChanged:false};
async function api(path,method='GET'){
 const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(30000)});
 const body=await r.json();
 if(!r.ok||body.success!==true)throw Error('Cloudflare '+method+' HTTP '+r.status);
 return body.result;
}
try{
 const list=await api('/hyperdrive/configs?per_page=100');
 const candidates=list.filter(x=>x.name==='mkety-trading-replica-vpc');
 if(candidates.length!==1)throw Error('candidate absent or ambiguous');
 const hd=candidates[0];
 if(process.env.EXPECTED_TRADING_HYPERDRIVE_ID&&hd.id!==process.env.EXPECTED_TRADING_HYPERDRIVE_ID)throw Error('candidate differs from reviewed production binding');
 candidate=hd;
 if(!/^[a-f0-9]{32}$/i.test(hd.id||'')||hd.origin?.database!=='mkety'||hd.origin?.user!=='trading_replica_vpc'||! /^[a-f0-9-]{36}$/i.test(hd.origin?.service_id??hd.origin?.vpc_service_id??'')||hd.origin?.access_client_id||hd.caching?.disabled!==true)throw Error('candidate identity mismatch');
 const sub=await api('/workers/subdomain');
 if(!/^[a-z0-9-]+$/.test(sub?.subdomain||''))throw Error('probe subdomain unavailable');
 const secret=randomBytes(32).toString('hex');
 console.log('::add-mask::'+secret);
 fs.mkdirSync(temp,{mode:0o700});
 fs.copyFileSync('.github/scripts/trading_replica_vpc_worker.mjs',resolve(temp,'worker.mjs'));
 const config=resolve(temp,'wrangler.json'),secrets=resolve(temp,'secrets.json');
 fs.writeFileSync(config,JSON.stringify({name,main:'./worker.mjs',compatibility_date:'2024-09-23',compatibility_flags:['nodejs_compat'],workers_dev:true,preview_urls:false,hyperdrive:[{binding:'TRADING_PG',id:hd.id}]}),{mode:0o600});
 fs.writeFileSync(secrets,JSON.stringify({PROBE_TOKEN:secret}),{mode:0o600});
 stage='deployment';
 attempted=true;
 const d=spawnSync('npx',['--no-install','wrangler','deploy','--config',config,'--secrets-file',secrets],{cwd:'cloudflare-v2',encoding:'utf8',timeout:120000,stdio:['ignore','pipe','pipe']});
 if(d.status!==0)throw Error('temporary binding deployment failed');
 fs.unlinkSync(secrets);
 stage='restricted_sql';
 for(let i=0;i<5;i++){
  const response=await fetch('https://'+name+'.'+sub.subdomain+'.workers.dev',{method:'POST',headers:{Authorization:'Bearer '+secret},redirect:'error',signal:AbortSignal.timeout(30000)});
  if(response.ok){
   const p=await response.json();
   report.probe={ok:p.ok===true,restrictedRole:p.restrictedRole===true,readOnly:p.readOnly===true,fenced:p.fenced===true,lockVerified:p.lockVerified===true,authority:p.authority==='d1'?'d1':'unknown',epoch:p.epoch===1?1:null,code:/^[A-Z0-9_]{1,20}$/.test(p.code||'')?p.code:null};
   if(report.probe.ok)break;
   if(!['08006','08001','UNKNOWN'].includes(p.code))break;
  }
  if(i<4)await new Promise(r=>setTimeout(r,3000));
 }
 const p=report.probe;
 if(!p?.ok||!p.restrictedRole||!p.readOnly||!p.fenced||!p.lockVerified||p.authority!=='d1'||p.epoch!==1)throw Error('restricted SQL proof failed');
 report.ok=true;report.hyperdriveId=hd.id;
}catch(e){report.failure=/^Cloudflare [A-Z]+ HTTP \d+$/.test(e.message)?e.message:/^[a-zA-Z ]{1,80}$/.test(e.message)?e.message:'proof failed';report.stage=stage;}
finally{
 if(attempted){try{await api('/workers/scripts/'+name,'DELETE');report.cleanup='deleted';}catch{report.cleanup='unconfirmed';}}
 if(report.ok){
  try{assertRestrictedBinding({resource:candidate,expectedId:report.hyperdriveId,proof:report});}
  catch{report.ok=false;report.stage='final_gate';report.failure='restricted binding gate failed';}
 }
 fs.rmSync(temp,{recursive:true,force:true});
 const {hyperdriveId,...safe}=report;
 console.log('Trading-owned restricted binding proof: '+JSON.stringify(safe));
 fs.writeFileSync('trading-restricted-binding-proof.json',JSON.stringify(report,null,2)+'\n');
}
if(!report.ok||report.cleanup!=='deleted')process.exitCode=1;
