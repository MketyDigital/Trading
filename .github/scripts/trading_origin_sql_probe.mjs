import fs from 'node:fs';
const {OCI_COOLIFY_URL:rawUrl,OCI_COOLIFY_TOKEN:rawToken,TRADING_PG_STAGING_DATABASE_URL:dbUrl,GITHUB_SHA:sha,GITHUB_RUN_ID:runId,CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:cfToken}=process.env;
if(!rawUrl||!rawToken||!dbUrl||!/^\w{40}$/.test(sha||'')||!/^\d+$/.test(runId||''))throw Error('protected probe inputs unavailable');
const url=new URL(rawUrl.trim());
if(url.protocol!=='https:'||url.username||url.password||url.hash||url.search)throw Error('invalid management URL');
const api=url.toString().replace(/\/$/,'').replace(/\/api\/v1$/,'')+'/api/v1';
const token=rawToken.trim();
const database='hgxwkiyxgbmb2i3pl57kmxc8',project='0zqhpkprlhtvlacmsgmfyyhs',server='ynkdc4tx6bi7cyxf0kuy8kte',environment='rtebcetyfvzlaiqitzcp0gl8';
const appName='trading-pg-ro-probe-'+runId;
async function call(path,{method='GET',body}={}){
 const response=await fetch(api+path,{method,redirect:'manual',headers:{Authorization:'Bearer '+token,Accept:'application/json',...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(60000)});
 if(!response.ok)throw Error('Coolify '+method+' failed (HTTP '+response.status+')');
 if(method==='DELETE')return null;
 return response.json();
}
const unpack=x=>x?.data??x?.result??x;
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const report={direct:null,hyperdrive:null,cleanup:null};
async function analytics(){
 if(!/^[a-f0-9]{32}$/i.test(account||'')||!cfToken)return{available:false,reason:'credentials_unavailable'};
 const text=fs.readFileSync('cloudflare-v2/wrangler.toml','utf8');
 const id=(text.split('[[hyperdrive]]')[1]||'').split('\n[[')[0].match(/^id\s*=\s*"([a-f0-9]{32})"/m)?.[1];
 if(!id)return{available:false,reason:'binding_unavailable'};
 const variables={accountTag:account,configId:id,datetimeStart:new Date(Date.now()-86400000).toISOString(),datetimeEnd:new Date().toISOString()};
 const query=`query TradingHyperdriveMetrics($accountTag: string!, $configId: string!, $datetimeStart: Time!, $datetimeEnd: Time!) {
 viewer { accounts(filter:{accountTag:$accountTag}) {
 queries: hyperdriveQueriesAdaptiveGroups(limit:100, filter:{configId:$configId,datetime_geq:$datetimeStart,datetime_leq:$datetimeEnd}) { count dimensions { eventStatus } }
 pools: hyperdrivePoolSizesAdaptiveGroups(limit:100, filter:{configId:$configId,datetime_geq:$datetimeStart,datetime_leq:$datetimeEnd}) { avg { currentPoolSize availablePoolSlots waitingClients } max { maxPoolSize currentPoolSize waitingClients } }
 } } }`;
 try{
 const response=await fetch('https://api.cloudflare.com/client/v4/graphql',{method:'POST',headers:{Authorization:'Bearer '+cfToken,'Content-Type':'application/json'},body:JSON.stringify({query,variables}),signal:AbortSignal.timeout(30000)});
 const body=await response.json();
 const result=body.data?.viewer?.accounts?.[0];
 if(!response.ok||body.errors?.length||!result)return{available:false,status:response.status,reason:'analytics_not_available'};
 return{available:true,windowHours:24,queries:(result.queries||[]).map(x=>({status:x.dimensions?.eventStatus==='complete'?'complete':x.dimensions?.eventStatus==='error'?'error':'other',count:Number(x.count)})),pools:(result.pools||[]).map(x=>({avg:x.avg,max:x.max}))};
 }catch{return{available:false,reason:'analytics_request_failed'};}
}
let app=null,stage='metadata';
try{
 report.hyperdrive=await analytics();
 console.log('Hyperdrive aggregate metrics: '+JSON.stringify(report.hyperdrive));
 const payload=await call('/databases/'+database),db=payload.database??unpack(payload);
 const envPayload=await call('/projects/'+project+'/environments');
 const envs=Array.isArray(envPayload)?envPayload:envPayload.environments??unpack(envPayload);
 if(!Array.isArray(envs))throw Error('environment inventory unavailable');
 const env=envs.find(x=>String(x.id)===String(db.environment_id));
 if(db.name!=='mkety-postgres'||db.is_public!==false||!String(db.status||'').includes('healthy')||env?.uuid!==environment||env?.name!=='production')throw Error('private production database identity not verified');
 stage='create';
 const created=await call('/applications/public',{method:'POST',body:{project_uuid:project,server_uuid:server,environment_uuid:environment,git_repository:'https://github.com/MketyDigital/Trading',git_branch:'main',git_commit_sha:sha,build_pack:'dockerfile',dockerfile_location:'/ops/coolify-staging-postgres-probe/Dockerfile',ports_exposes:'3000',name:appName,description:'Temporary private read-only Trading PostgreSQL probe',autogenerate_domain:false,connect_to_docker_network:true,instant_deploy:false}});
 if(!/^[a-z0-9-]{8,64}$/i.test(created?.uuid||''))throw Error('probe app identity not confirmed');
 app=created.uuid;
 stage='configure';
 await call('/applications/'+app+'/storages',{method:'POST',body:{type:'file',is_host_file:true,fs_path:'/data/coolify/ssl/coolify-ca.crt',mount_path:'/etc/ssl/certs/coolify-ca.crt'}});
 for(const [key,value] of [['TRADING_PG_EXPECTED_DATABASE','mkety'],['TRADING_PG_STAGING_DATABASE_URL',dbUrl],['TRADING_PG_CA_FILE','/etc/ssl/certs/coolify-ca.crt']]){
 await call('/applications/'+app+'/envs',{method:'POST',body:{key,value,is_preview:false,is_literal:true,is_multiline:false,is_shown_once:key==='TRADING_PG_STAGING_DATABASE_URL'}});
 }
 stage='deploy';
 const deploy=await call('/deploy?uuid='+app+'&force=true',{method:'POST'});
 const deployment=deploy?.deployments?.[0]?.deployment_uuid;
 if(!/^[a-z0-9-]{8,64}$/i.test(deployment||''))throw Error('deployment identity not confirmed');
 let finished=false;
 for(let i=0;i<60;i++){
 const x=await call('/deployments/'+deployment);
 const status=String(x.status||'').toLowerCase();
 if(['finished','success','successful','succeeded','completed'].includes(status)){finished=true;break;}
 if(['failed','failure','error','cancelled','canceled'].includes(status))throw Error('probe deployment failed');
 await pause(5000);
 }
 if(!finished)throw Error('probe deployment timed out');
 stage='sql';
 for(let i=0;i<24;i++){
 const x=await call('/applications/'+app+'/logs?lines=100&show_timestamps=false');
 const lines=String(x.logs||'').split(/\r?\n/);
 const failure=lines.find(s=>s.startsWith('TRADING_PROBE_FAILED='));
 if(failure){
 let reason='unclassified';try{const m=JSON.parse(failure.slice('TRADING_PROBE_FAILED='.length)).message;reason=String(m).match(/\(code ([A-Z0-9_-]{2,16})\)/)?.[1]||reason;}catch{}
 report.direct={ok:false,stage,reason};break;
 }
 const line=lines.find(s=>s.startsWith('TRADING_PG_PROBE_OK='));
 if(line){
 const data=JSON.parse(line.slice('TRADING_PG_PROBE_OK='.length));
 if(data.databaseName!=='mkety'||data.transactionReadOnly!==true)throw Error('unexpected SQL probe identity');
 const a=data.tradingSchemaAudit;
 report.direct={ok:true,readOnly:true,expectedDatabase:true,tradingSchemaExists:data.tradingSchemaExists===true,authority:a?.activeAuthority??null,writesFenced:a?.writesFenced??null,schemaComplete:a?.status==='complete',migrationVersions:(a?.migrationVersions||[]).filter(v=>/^\d{4}$/.test(v)),probeRoleIsSuperuser:data.roleIsSuperuser===true};
 break;
 }
 await pause(5000);
 }
 if(!report.direct)report.direct={ok:false,stage,reason:'probe_timeout'};
}catch(error){
 report.direct={ok:false,stage,reason:/^Coolify [A-Z]+ failed \(HTTP \d+\)$/.test(error.message)?error.message:'probe_failed'};
}finally{
 // Clean up only the unique application created for this run. Recover exact
 // name if the create response was ambiguous; never touch the shared DB.
 try{
 if(!app&&stage==='create'){
 const data=await call('/applications');const rows=Array.isArray(data)?data:data.applications??unpack(data);
 const matches=Array.isArray(rows)?rows.filter(x=>x.name===appName&&/^[a-z0-9-]{8,64}$/i.test(x.uuid||'')):[];
 if(matches.length===1)app=matches[0].uuid;
 if(matches.length>1)throw Error('ambiguous probe app');
 }
 if(app){await call('/applications/'+app,{method:'DELETE'});report.cleanup='deleted';}
 else report.cleanup='no_app';
 }catch{report.cleanup='failed';}
 console.log('Direct private PostgreSQL SQL proof: '+JSON.stringify(report.direct));
 console.log('Temporary probe cleanup: '+report.cleanup);
 fs.writeFileSync('trading-origin-sql-probe.json',JSON.stringify(report,null,2)+'\n');
}
if(report.cleanup==='failed'||!report.direct?.ok)process.exitCode=1;
