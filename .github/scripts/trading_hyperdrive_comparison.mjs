import fs from 'node:fs';
import {randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
const {CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:apiToken,GITHUB_RUN_ID:runId}=process.env;
if(!/^[a-f0-9]{32}$/i.test(account||'')||!apiToken||!/^\d+$/.test(runId||''))throw Error('protected inputs unavailable');
const base='https://api.cloudflare.com/client/v4/accounts/'+account,name='trading-hd-proof-'+runId;
async function api(path,method='GET'){
 const res=await fetch(base+path,{method,headers:{Authorization:'Bearer '+apiToken},signal:AbortSignal.timeout(30000)});
 const body=await res.json();
 if(!res.ok||body.success!==true)throw Error('Cloudflare '+method+' HTTP '+res.status);
 return body.result;
}
const list=await api('/hyperdrive/configs?per_page=100');
function match(n){const m=list.filter(x=>x.name===n&&x.origin?.database==='mkety');if(m.length!==1||! /^[a-f0-9]{32}$/i.test(m[0].id))throw Error('expected Hyperdrive not uniquely found');return m[0];}
const legacy=match('mkety-production-db'),modern=match('mkety-production-db-v2');
if(!legacy.origin?.access_client_id||!(modern.origin?.service_id||modern.origin?.vpc_service_id)||legacy.id===modern.id)throw Error('expected old and VPC-backed paths not confirmed');
const config=fs.readFileSync('cloudflare-v2/wrangler.toml','utf8').split('[[hyperdrive]]')[1]?.split('\n[[')[0]||'';
if(config.match(/^id\s*=\s*"([^"]+)"/m)?.[1]!==legacy.id)throw Error('Trading binding changed');
const token=randomBytes(32).toString('hex');
console.log('::add-mask::'+token);
const temp=resolve('cloudflare-v2/.trading-hd-proof-'+runId);
fs.mkdirSync(temp,{mode:0o700});
fs.copyFileSync('.github/scripts/trading_hyperdrive_comparison_worker.mjs',resolve(temp,'worker.mjs'));
const configPath=resolve(temp,'wrangler.json');
const secretPath=resolve(temp,'secrets.json');
fs.writeFileSync(configPath,JSON.stringify({name,main:'./worker.mjs',compatibility_date:'2024-09-23',compatibility_flags:['nodejs_compat'],workers_dev:true,preview_urls:false,hyperdrive:[{binding:'LEGACY',id:legacy.id},{binding:'MODERN',id:modern.id}]}),{mode:0o600});
fs.writeFileSync(secretPath,JSON.stringify({PROBE_TOKEN:token}),{mode:0o600});
let attempted=false,report={legacy:null,modern:null,cleanup:null};
try{
 const subdomain=await api('/workers/subdomain');
 if(!/^[a-z0-9-]+$/.test(subdomain?.subdomain||''))throw Error('Worker subdomain unavailable');
 attempted=true;
 const d=spawnSync('npx',['--no-install','wrangler','deploy','--config',configPath,'--secrets-file',secretPath],{cwd:'cloudflare-v2',encoding:'utf8',timeout:120000,stdio:['ignore','pipe','pipe']});
 if(d.status!==0)throw Error('temporary probe deploy failed');
 fs.unlinkSync(secretPath);
 const host='https://'+name+'.'+subdomain.subdomain+'.workers.dev';
 for(let i=0;i<5;i++){
 const response=await fetch(host,{method:'POST',headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(40000)});
 if(response.ok){const data=await response.json();if(typeof data.legacy?.ok!=='boolean'||typeof data.modern?.ok!=='boolean')throw Error('unexpected probe result');report.legacy=data.legacy;report.modern=data.modern;break;}
 if(![404,502,503,504].includes(response.status))throw Error('probe HTTP '+response.status);
 if(i<4)await new Promise(resolve=>setTimeout(resolve,3000));
 }
 if(!report.modern)throw Error('probe response unavailable');
}catch(e){report.failure=['temporary probe deploy failed','probe response unavailable','unexpected probe result','Worker subdomain unavailable'].includes(e.message)?e.message:'probe failed';}
finally{
 try{if(attempted){await api('/workers/scripts/'+name,'DELETE');report.cleanup='deleted';}else report.cleanup='not_created';}catch{report.cleanup='unconfirmed';}
 fs.rmSync(temp,{recursive:true,force:true});
 console.log('Legacy versus VPC Hyperdrive read-only comparison: '+JSON.stringify(report));
 fs.writeFileSync('trading-hd-comparison.json',JSON.stringify(report,null,2)+'\n');
}
if(!report.modern||report.cleanup==='unconfirmed')process.exitCode=1;
