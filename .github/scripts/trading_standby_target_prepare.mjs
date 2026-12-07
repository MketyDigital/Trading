const {OCI_COOLIFY_URL:rawUrl,OCI_COOLIFY_TOKEN:token,TRADING_PG_STAGING_DATABASE_URL:dbUrl,GITHUB_SHA:sha,GITHUB_RUN_ID:runId}=process.env;
if(!rawUrl||!token||!dbUrl||!/^[a-f0-9]{40}$/.test(sha||'')||!/^\d+$/.test(runId||''))throw Error('Protected inputs unavailable');
const url=new URL(rawUrl.trim());
if(url.protocol!=='https:'||url.username||url.password||url.hash||url.search)throw Error('Invalid management URL');
const root=url.toString().replace(/\/$/,'').replace(/\/api\/v1$/,'')+'/api/v1';
const reverse=process.env.TRADING_PREPARE_REVERSE==='true';
const name='trading-standby-target-'+runId;
const database='hgxwkiyxgbmb2i3pl57kmxc8',project='0zqhpkprlhtvlacmsgmfyyhs',server='ynkdc4tx6bi7cyxf0kuy8kte',environment='rtebcetyfvzlaiqitzcp0gl8';
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const rows=x=>Array.isArray(x)?x:Array.isArray(x?.data)?x.data:Array.isArray(x?.result)?x.result:[];
async function api(path,method='GET',body){
 const r=await fetch(root+path,{method,redirect:'error',headers:{Authorization:'Bearer '+token.trim(),Accept:'application/json',...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(60000)});
 if(!r.ok)throw Error('Coolify '+method+' HTTP '+r.status);
 if(method==='DELETE')return null;
 return r.json();
}
let app=null,attempted=false,stage='identity',report={ok:false,cleanup:'not_created'};
try{
 const dbRaw=await api('/databases/'+database),envRaw=await api('/projects/'+project+'/environments');
 const db=dbRaw.database??dbRaw.data??dbRaw,env=rows(envRaw.environments??envRaw).find(x=>String(x.id)===String(db.environment_id));
 if(db.name!=='mkety-postgres'||db.is_public!==false||!String(db.status||'').includes('healthy')||env?.uuid!==environment||env?.name!=='production')throw Error('Private database identity gate');
 if(rows(await api('/applications')).some(x=>x.name===name))throw Error('Temporary app already exists');
 stage='bootstrap_app';attempted=true;
 const created=await api('/applications/public','POST',{project_uuid:project,server_uuid:server,environment_uuid:environment,git_repository:'https://github.com/MketyDigital/Trading',git_branch:'main',git_commit_sha:sha,build_pack:'dockerfile',dockerfile_location:'/ops/trading-standby-target/Dockerfile',ports_exposes:'3000',name,description:'Temporary scoped Trading standby target setup',autogenerate_domain:false,connect_to_docker_network:true,instant_deploy:false});
 if(!/^[a-z0-9-]{8,64}$/i.test(created?.uuid||''))throw Error('Temporary app identity unavailable');
 app=created.uuid;
 await api('/applications/'+app+'/storages','POST',{type:'file',is_host_file:true,fs_path:'/data/coolify/ssl/coolify-ca.crt',mount_path:'/etc/ssl/certs/coolify-ca.crt'});
 for(const [key,value] of [['TRADING_PG_STAGING_DATABASE_URL',dbUrl],['TRADING_STANDBY_CONFIRM',reverse?'PREPARE_TRADING_REVERSE_QUEUE':'PREPARE_TRADING_PASSIVE_STANDBY']])await api('/applications/'+app+'/envs','POST',{key,value,is_preview:false,is_literal:true,is_multiline:false,is_shown_once:key==='TRADING_PG_STAGING_DATABASE_URL'});
 stage='deployment';const dep=(await api('/deploy?uuid='+app+'&force=true','POST'))?.deployments?.[0]?.deployment_uuid;
 if(!/^[a-z0-9-]{8,64}$/i.test(dep||''))throw Error('Deployment identity unavailable');
 let finished=false;
 for(let i=0;i<60;i++){const status=String((await api('/deployments/'+dep)).status||'').toLowerCase();if(['finished','success','successful','succeeded','completed'].includes(status)){finished=true;break;}if(['failed','failure','error','cancelled','canceled'].includes(status))throw Error('Target setup deployment failed');await pause(5000);}
 if(!finished)throw Error('Target setup deployment timeout');
 stage='installation';
 for(let i=0;i<24;i++){
  const log=await api('/applications/'+app+'/logs?lines=100&show_timestamps=false'),lines=String(log.logs||'').split(/\r?\n/);
  const failure=lines.find(x=>x.startsWith('TRADING_STANDBY_TARGET_FAILED='));
  if(failure){const p=JSON.parse(failure.slice('TRADING_STANDBY_TARGET_FAILED='.length));report.installStage=/^[a-z_]{1,40}$/.test(p.stage)?p.stage:'unknown';report.installCode=/^[A-Z0-9_]{1,40}$/.test(p.code)?p.code:'unknown';throw Error('Scoped target setup failed');}
  const success=lines.find(x=>x.startsWith('TRADING_STANDBY_TARGET_OK='));
  if(success){const p=JSON.parse(success.slice('TRADING_STANDBY_TARGET_OK='.length));if(p.ok!==true||p.replicaTables!==28||p.captureInstalled!==true||p.promotionReady!==false||(reverse&&p.reverseQueuePrepared!==true)||!Number.isSafeInteger(p.operationLogsDeleted)||p.operationLogsDeleted<0)throw Error('Unexpected target setup proof');report={...report,...p,ok:true};break;}
  await pause(5000);
 }
 if(!report.ok)throw Error('Target setup proof unavailable');
}catch(e){report.stage=stage;report.failure=/^(Coolify [A-Z]+ HTTP \d+|[A-Za-z ]{1,80})$/.test(e.message)?e.message:'Target setup failed';}
finally{
 try{if(!app&&attempted){const matching=rows(await api('/applications')).filter(x=>x.name===name&&/^[a-z0-9-]{8,64}$/i.test(x.uuid||''));if(matching.length>1)throw Error('Ambiguous temporary app');app=matching[0]?.uuid;}if(app){await api('/applications/'+app,'DELETE');report.cleanup='deleted';}}catch{report.cleanup='unconfirmed';}
 console.log('Trading standby scoped target preparation: '+JSON.stringify(report));
}
if(!report.ok||report.cleanup!=='deleted')process.exitCode=1;
