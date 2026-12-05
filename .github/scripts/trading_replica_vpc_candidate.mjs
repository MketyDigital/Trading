import fs from 'node:fs';
import { randomBytes,X509Certificate } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { isIP } from 'node:net';
import {classifyHyperdriveErrors,createWhenRoutable} from './trading_replica_vpc_route.mjs';
const {CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:cfToken,OCI_COOLIFY_URL:rawUrl,OCI_COOLIFY_TOKEN:rawToken,TRADING_PG_STAGING_DATABASE_URL:dbUrl,GITHUB_SHA:sha,GITHUB_RUN_ID:runId}=process.env;
if(!/^[a-f0-9]{32}$/i.test(account||'')||!cfToken||!rawUrl||!rawToken||!dbUrl||! /^[a-f0-9]{40}$/.test(sha||'')||!/^\d+$/.test(runId||''))throw Error('protected inputs unavailable');
const url=new URL(rawUrl.trim());
if(url.protocol!=='https:'||url.username||url.password||url.hash||url.search)throw Error('invalid management URL');
const coolify=url.toString().replace(/\/$/,'').replace(/\/api\/v1$/,'')+'/api/v1',cf='https://api.cloudflare.com/client/v4/accounts/'+account;
const proxyName='mkety-trading-replica-proxy',proxyHost='trading-replica-db.mkety.com';
const hdName='mkety-trading-replica-vpc',serviceName='mkety-trading-postgres-private',caName='mkety-trading-postgres-private-ca';
const appName='trading-replica-vpc-bootstrap-'+runId,workerName='trading-replica-vpc-proof-'+runId;
const password=randomBytes(32).toString('hex'),probeToken=randomBytes(32).toString('hex');
console.log('::add-mask::'+password);console.log('::add-mask::'+probeToken);
const database='hgxwkiyxgbmb2i3pl57kmxc8',project='0zqhpkprlhtvlacmsgmfyyhs',server='ynkdc4tx6bi7cyxf0kuy8kte',environment='rtebcetyfvzlaiqitzcp0gl8';
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function request(root,token,path,method='GET',body){
 const res=await fetch(root+path,{method,redirect:'manual',headers:{Authorization:'Bearer '+token,Accept:'application/json',...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(60000)});
 if(!res.ok){
  const err=Error((root===cf?'Cloudflare':'Coolify')+' '+method+' HTTP '+res.status);
  if(root===cf){const body=await res.json().catch(()=>null);const {codes,kind}=classifyHyperdriveErrors(body?.errors);err.apiCodes=codes;err.apiKind=kind;}
  throw err;
 }
 if(method==='DELETE'&&root!==cf)return null;
 const json=await res.json();
 if(root===cf){if(json.success!==true)throw Error('Cloudflare API rejected operation');return json.result;}
 return json;
}
const cloud=(path,method,body)=>request(cf,cfToken,path,method,body),cool=(path,method,body)=>request(coolify,rawToken.trim(),path,method,body);
const rows=x=>Array.isArray(x)?x:Array.isArray(x?.data)?x.data:Array.isArray(x?.result)?x.result:[];
const uuid=x=>typeof x==='string'&&/^[a-f0-9-]{36}$/i.test(x);
const hdId=x=>typeof x==='string'&&/^[a-f0-9]{32}$/i.test(x);
const recovery=process.env.TRADING_REPLICA_RECOVERY==='RECOVER_UNUSED_TRADING_ROLE_47527450510';
const temp=resolve('cloudflare-v2/.trading-replica-vpc-'+runId);
let app=null,appAttempt=false,probeAttempt=false,proxy=null,proxyAttempt=false,originCert=null,service=null,hyperdrive=null,roleMayExist=false,stage='preflight';
const report={ok:false,stage,roleMayExist:false,cleanup:{},productionBindingChanged:false};
try{
 const [dbPayload,envPayload,tunnels,configs,services,apps]=await Promise.all([cool('/databases/'+database),cool('/projects/'+project+'/environments'),cloud('/cfd_tunnel?is_deleted=false&per_page=100'),cloud('/hyperdrive/configs?per_page=100'),cloud('/connectivity/directory/services'),cool('/applications')]);
 const db=dbPayload.database??dbPayload.data??dbPayload;
 const envs=rows(envPayload.environments??envPayload);
 const env=envs.find(x=>String(x.id)===String(db.environment_id));
 if(db.name!=='mkety-postgres'||db.is_public!==false||!String(db.status||'').includes('healthy')||env?.uuid!==environment||env?.name!=='production')throw Error('private database identity gate');
 if(!Array.isArray(tunnels)||!Array.isArray(configs)||!Array.isArray(services)||!Array.isArray(rows(apps)))throw Error('unexpected Cloudflare inventory');
 const tunnel=tunnels.filter(x=>x.name==='mkety-production-vpc'&&x.status==='healthy');
 const modern=configs.filter(x=>x.name==='mkety-production-db-v2'&&x.origin?.database==='mkety');
 if(tunnel.length!==1||!uuid(tunnel[0].id)||modern.length!==1||!(modern[0].origin.service_id||modern[0].origin.vpc_service_id))throw Error('existing VPC path not confirmed');
 if(configs.some(x=>x.name===hdName||x.origin?.user==='trading_replica_vpc')||services.some(x=>x.name===serviceName)||rows(apps).some(x=>x.name===proxyName))throw Error('candidate resources already exist; inspect before rerunning');
 stage='private_bootstrap';
 appAttempt=true;
 const created=await cool('/applications/public','POST',{project_uuid:project,server_uuid:server,environment_uuid:environment,git_repository:'https://github.com/MketyDigital/Trading',git_branch:'main',git_commit_sha:sha,build_pack:'dockerfile',dockerfile_location:'/ops/trading-replica-vpc/Dockerfile',ports_exposes:'3000',name:appName,description:'Temporary restricted Trading replica role bootstrap',autogenerate_domain:false,connect_to_docker_network:true,instant_deploy:false});
 if(!/^[a-z0-9-]{8,64}$/i.test(created?.uuid||''))throw Error('bootstrap app identity unavailable');
 app=created.uuid;
 await cool('/applications/'+app+'/storages','POST',{type:'file',is_host_file:true,fs_path:'/data/coolify/ssl/coolify-ca.crt',mount_path:'/etc/ssl/certs/coolify-ca.crt'});
 for(const [key,value] of [['TRADING_PG_STAGING_DATABASE_URL',dbUrl],['TRADING_REPLICA_PASSWORD',password],['TRADING_REPLICA_CONFIRM','PROVISION_TRADING_REPLICA_VPC'],...(recovery?[['TRADING_REPLICA_RECOVERY','RECOVER_UNUSED_TRADING_ROLE_47527450510']]:[])]){
 await cool('/applications/'+app+'/envs','POST',{key,value,is_preview:false,is_literal:true,is_multiline:false,is_shown_once:key!=='TRADING_REPLICA_CONFIRM'});
 }
 roleMayExist=true;
 const dep=(await cool('/deploy?uuid='+app+'&force=true','POST'))?.deployments?.[0]?.deployment_uuid;
 if(!/^[a-z0-9-]{8,64}$/i.test(dep||''))throw Error('bootstrap deployment unavailable');
 let finished=false;
 for(let i=0;i<60;i++){const status=String((await cool('/deployments/'+dep)).status||'').toLowerCase();if(['finished','success','successful','succeeded','completed'].includes(status)){finished=true;break;}if(['failed','failure','error','cancelled','canceled'].includes(status))throw Error('bootstrap deployment failed');await pause(5000);}
 if(!finished)throw Error('bootstrap deployment timed out');
 let bootstrap;
 for(let i=0;i<24;i++){
 const log=await cool('/applications/'+app+'/logs?lines=100&show_timestamps=false');
 const lines=String(log.logs||'').split(/\r?\n/);
 const failure=lines.find(x=>x.startsWith('TRADING_REPLICA_BOOTSTRAP_FAILED='));
 if(failure){let evidence;try{evidence=JSON.parse(failure.slice('TRADING_REPLICA_BOOTSTRAP_FAILED='.length));}catch{}
 const stages=new Set(['confirmation','database_url','ca_read','ca_validate','private_dns','client_config','connect','private_origin_query','private_origin_gate','role_inventory','role_provision','restricted_login']);
 if(stages.has(evidence?.stage))report.bootstrapFailureStage=evidence.stage;
 if(evidence?.stage==='private_origin_gate'&&['database','tls','port','privateIpv4','resolvedPeer'].every(k=>typeof evidence.originChecks?.[k]==='boolean'))report.originChecks=Object.fromEntries(['database','tls','port','privateIpv4','resolvedPeer'].map(k=>[k,evidence.originChecks[k]]));
 if(/^[A-Z0-9_]{1,48}$/.test(evidence?.code||''))report.bootstrapFailureCode=evidence.code;
 if(/^Replica role provisioning failed at [a-z_]+ \([A-Z0-9_]+\)$/.test(evidence?.reason||''))report.roleFailure=evidence.reason;
 throw Error('role bootstrap failed');}
 const success=lines.find(x=>x.startsWith('TRADING_REPLICA_BOOTSTRAP_OK='));
 if(success){bootstrap=JSON.parse(success.slice('TRADING_REPLICA_BOOTSTRAP_OK='.length));break;}
 await pause(5000);
 }
 if(!bootstrap?.proof?.authorityFence||bootstrap.proof.externalAccess!==false||bootstrap.proof.elevated!==false||bootstrap.proof.role!=='trading_replica_vpc'||bootstrap.port!==5432||isIP(bootstrap.ip)!==4||! /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(bootstrap.ip))throw Error('role or private origin proof unavailable');
 const cert=new X509Certificate(bootstrap.ca);
 if(!cert.ca||Date.parse(cert.validTo)<=Date.now()||/PRIVATE KEY/.test(bootstrap.ca))throw Error('invalid private CA');
 report.role=bootstrap.proof;
 console.log('Restricted passive replica role verified: '+JSON.stringify(report.role));
 // The bootstrap no longer needs the administrative credential.
 await cool('/applications/'+app,'DELETE');app=null;appAttempt=false;report.cleanup.bootstrap='deleted';
 stage='proxy_certificate';
 fs.mkdirSync(temp,{mode:0o700});
 const keyPath=resolve(temp,'origin-key.pem'),csrPath=resolve(temp,'origin.csr');
 const issued=spawnSync('openssl',['req','-new','-newkey','rsa:2048','-nodes','-keyout',keyPath,'-out',csrPath,'-subj','/CN='+proxyHost,'-addext','subjectAltName=DNS:'+proxyHost],{stdio:'ignore'});
 if(issued.status!==0)throw Error('origin CSR generation failed');
 const key=fs.readFileSync(keyPath,'utf8'),key64=Buffer.from(key).toString('base64');
 console.log('::add-mask::'+key64);
 const certResponse=await fetch('https://api.cloudflare.com/client/v4/certificates',{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+cfToken,'Content-Type':'application/json'},body:JSON.stringify({csr:fs.readFileSync(csrPath,'utf8'),hostnames:[proxyHost],request_type:'origin-rsa',requested_validity:5475}),signal:AbortSignal.timeout(30000)});
 const certPayload=await certResponse.json();
 if(!certResponse.ok||certPayload.success!==true||!certPayload.result?.id||!certPayload.result?.certificate)throw Error('origin certificate issue failed');
 originCert=certPayload.result.id;
 const leaf=new X509Certificate(certPayload.result.certificate);
 const rootResponse=await fetch('https://developers.cloudflare.com/ssl/static/origin_ca_rsa_root.pem',{redirect:'error',signal:AbortSignal.timeout(30000)});
 if(!rootResponse.ok)throw Error('origin root unavailable');
 const rootPem=await rootResponse.text(),root=new X509Certificate(rootPem);
 if(!root.ca||!leaf.verify(root.publicKey)||!leaf.checkHost(proxyHost)||Date.parse(leaf.validTo)<=Date.now())throw Error('origin certificate identity failed');
 stage='private_proxy';
 proxyAttempt=true;
 const proxyApp=await cool('/applications/public','POST',{project_uuid:project,server_uuid:server,environment_uuid:environment,git_repository:'https://github.com/MketyDigital/Trading',git_branch:'main',git_commit_sha:sha,build_pack:'dockerfile',dockerfile_location:'/ops/trading-replica-proxy/Dockerfile.final',ports_exposes:'6432',name:proxyName,custom_internal_name:proxyName,description:'Dedicated restricted Trading TLS proxy',autogenerate_domain:false,connect_to_docker_network:true,instant_deploy:false});
 if(!/^[a-z0-9-]{8,64}$/i.test(proxyApp?.uuid||''))throw Error('proxy app identity unavailable');
 proxy=proxyApp.uuid;
 await cool('/applications/'+proxy+'/storages','POST',{type:'file',is_host_file:true,fs_path:'/data/coolify/ssl/coolify-ca.crt',mount_path:'/etc/mkety/coolify-ca.crt'});
 for(const [key,value] of Object.entries({DB_INTERNAL_HOST:bootstrap.ip,DB_INTERNAL_PORT:'5432',DB_NAME:'mkety',DB_USER:'trading_replica_vpc',DB_PASSWORD:password,DB_HOSTNAME:proxyHost,ORIGIN_CERT_B64:Buffer.from(leaf.toString()).toString('base64'),ORIGIN_KEY_B64:key64,ORIGIN_ROOT_B64:Buffer.from(rootPem).toString('base64')})){
 await cool('/applications/'+proxy+'/envs','POST',{key,value,is_preview:false,is_literal:true,is_multiline:false,is_shown_once:true});
 }
 const proxyDep=(await cool('/deploy?uuid='+proxy+'&force=true','POST'))?.deployments?.[0]?.deployment_uuid;
 if(!/^[a-z0-9-]{8,64}$/i.test(proxyDep||''))throw Error('proxy deployment unavailable');
 let proxyFinished=false;
 for(let i=0;i<90;i++){const status=String((await cool('/deployments/'+proxyDep)).status||'').toLowerCase();if(['finished','success','successful','succeeded','completed'].includes(status)){proxyFinished=true;break;}if(['failed','failure','error','cancelled','canceled'].includes(status))throw Error('proxy deployment failed');await pause(3000);}
 if(!proxyFinished)throw Error('proxy deployment timed out');
 let proxyIp=null;
 for(let i=0;i<40;i++){
 const logs=String((await cool('/applications/'+proxy+'/logs?lines=100&show_timestamps=false')).logs||'');
 const required=['MKETY_PGBOUNCER_V2_UPSTREAM_VERIFY_OK=true','MKETY_PGBOUNCER_V2_CLIENT_TLS_OK=true','MKETY_PGBOUNCER_V2_QUERY_OK=true','MKETY_PGBOUNCER_V2_READY=true'];
 const ip=logs.match(/TRADING_PROXY_PRIVATE_IPV4=([0-9.]+)/)?.[1];
 if(required.every(x=>logs.includes(x))&&isIP(ip||'')===4){const [a,b]=ip.split('.').map(Number);if(a===10||a===192&&b===168||a===172&&b>=16&&b<=31){proxyIp=ip;break;}}
 await pause(3000);
 }
 if(!proxyIp)throw Error('proxy TLS and private IPv4 proof unavailable');
 report.proxyVerified=true;
 stage='vpc_service';
 const createdService=await cloud('/connectivity/directory/services','POST',{name:serviceName,type:'tcp',tcp_port:6432,app_protocol:'postgresql',host:{ipv4:proxyIp,network:{tunnel_id:tunnel[0].id}},tls_settings:{cert_verification_mode:'verify_ca'}});
 if(!uuid(createdService?.service_id))throw Error('VPC service creation not confirmed');
 service=createdService.service_id;
 if(createdService.tls_settings?.cert_verification_mode!=='verify_ca')throw Error('VPC certificate verification not confirmed');
 stage='hyperdrive';
 // Allow the new private service to propagate before creating the pool.
 await pause(6000);
 const createdHd=await createWhenRoutable({
 create:()=>cloud('/hyperdrive/configs','POST',{name:hdName,origin:{scheme:'postgresql',database:'mkety',user:'trading_replica_vpc',password,service_id:service},caching:{disabled:true},origin_connection_limit:5}),
 assertAbsent:async()=>{const list=await cloud('/hyperdrive/configs?per_page=100');if(!Array.isArray(list)||list.some(x=>x.name===hdName||x.origin?.user==='trading_replica_vpc'))throw Error('candidate appeared during registration');},
 pause,onRetry:attempt=>console.log('Waiting for private VPC route propagation: attempt '+attempt+'/10')
 });
 if(!hdId(createdHd?.id))throw Error('Hyperdrive creation not confirmed');
 hyperdrive=createdHd.id;
 if((createdHd.origin?.service_id??createdHd.origin?.vpc_service_id)!==service||createdHd.origin?.user!=='trading_replica_vpc')throw Error('candidate role or VPC identity mismatch');
 stage='worker_proof';
 fs.mkdirSync(temp,{mode:0o700,recursive:true});
 fs.copyFileSync('.github/scripts/trading_replica_vpc_worker.mjs',resolve(temp,'worker.mjs'));
 const configPath=resolve(temp,'wrangler.json'),secretPath=resolve(temp,'secrets.json');
 fs.writeFileSync(configPath,JSON.stringify({name:workerName,main:'./worker.mjs',compatibility_date:'2024-09-23',compatibility_flags:['nodejs_compat'],workers_dev:true,preview_urls:false,hyperdrive:[{binding:'TRADING_PG',id:hyperdrive}]}),{mode:0o600});
 fs.writeFileSync(secretPath,JSON.stringify({PROBE_TOKEN:probeToken}),{mode:0o600});
 const sub=await cloud('/workers/subdomain');
 if(!/^[a-z0-9-]+$/.test(sub?.subdomain||''))throw Error('probe subdomain unavailable');
 probeAttempt=true;
 const deployed=spawnSync('npx',['--no-install','wrangler','deploy','--config',configPath,'--secrets-file',secretPath],{cwd:'cloudflare-v2',encoding:'utf8',timeout:120000,stdio:['ignore','pipe','pipe']});
 if(deployed.status!==0)throw Error('probe Worker deployment failed');
 fs.unlinkSync(secretPath);
 const host='https://'+workerName+'.'+sub.subdomain+'.workers.dev';
 for(let i=0;i<5;i++){
 const response=await fetch(host,{method:'POST',headers:{Authorization:'Bearer '+probeToken},signal:AbortSignal.timeout(30000)});
 if(response.ok){report.probe=await response.json();if(report.probe.ok===true)break;if(!['08006','08001','UNKNOWN'].includes(report.probe.code))break;}
 if(i<4)await pause(3000);
 }
 if(!report.probe?.ok||!report.probe.restrictedRole||!report.probe.fenced||!report.probe.lockVerified)throw Error('restricted Hyperdrive proof failed');
 report.ok=true;report.hyperdriveId=hyperdrive;report.serviceId=service;report.originCertificateId=originCert;report.proxyAppId=proxy;report.stage='candidate_verified';
}catch(e){if(e.apiCodes?.length)report.cloudflareErrorCodes=e.apiCodes;if(e.apiKind)report.cloudflareErrorKind=e.apiKind;report.stage=stage;report.failure=/^(Cloudflare|Coolify) [A-Z]+ HTTP \d+$/.test(e.message)?e.message:/^[a-zA-Z ]{1,100}$/.test(e.message)?e.message:'candidate_failed';}
finally{
 report.roleMayExist=roleMayExist;
 try{
 if(!app&&appAttempt){const inventory=rows((await cool('/applications')));const matches=inventory.filter(x=>x.name===appName&&/^[a-z0-9-]{8,64}$/i.test(x.uuid||''));if(matches.length===1)app=matches[0].uuid;if(matches.length>1)throw Error('ambiguous bootstrap app');}
 if(app){await cool('/applications/'+app,'DELETE');report.cleanup.bootstrap='deleted';}
 else if(!report.cleanup.bootstrap)report.cleanup.bootstrap='not_created';
 }catch{report.cleanup.bootstrap='unconfirmed';}
 try{if(probeAttempt){await cloud('/workers/scripts/'+workerName,'DELETE');report.cleanup.probe='deleted';}else report.cleanup.probe='not_created';}catch{report.cleanup.probe='unconfirmed';}
 // Only remove newly-created candidate IDs from this run on failure. Never
 // edit or delete the existing shared Hyperdrive, tunnel, proxy or database.
 if(!report.ok){
 for(const [key,path,id] of [['hyperdrive','/hyperdrive/configs/',hyperdrive],['service','/connectivity/directory/services/',service]]){
 if(id){try{await cloud(path+id,'DELETE');report.cleanup[key]='deleted';}catch{report.cleanup[key]='unconfirmed';}}
 }
 try{
 if(!proxy&&proxyAttempt){const items=rows(await cool('/applications')).filter(x=>x.name===proxyName&&/^[a-z0-9-]{8,64}$/i.test(x.uuid||''));if(items.length>1)throw Error('ambiguous proxy app');if(items.length===1)proxy=items[0].uuid;}
 if(proxy){await cool('/applications/'+proxy,'DELETE');report.cleanup.proxy='deleted';}
 }catch{report.cleanup.proxy='unconfirmed';}
 if(originCert){try{const response=await fetch('https://api.cloudflare.com/client/v4/certificates/'+encodeURIComponent(originCert),{method:'DELETE',redirect:'error',headers:{Authorization:'Bearer '+cfToken},signal:AbortSignal.timeout(30000)});if(!response.ok)throw Error('certificate cleanup failed');report.cleanup.originCertificate='deleted';}catch{report.cleanup.originCertificate='unconfirmed';}}
 }
 fs.rmSync(temp,{recursive:true,force:true});
 const {hyperdriveId,serviceId,originCertificateId,proxyAppId,...safe}=report;
 console.log('Trading restricted VPC candidate result: '+JSON.stringify(safe));
 fs.writeFileSync('trading-replica-vpc-candidate.json',JSON.stringify(report,null,2)+'\n');
}
if(!report.ok||Object.values(report.cleanup).includes('unconfirmed'))process.exitCode=1;
