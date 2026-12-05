import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {X509Certificate,createPrivateKey} from 'node:crypto';
import {privateIpv4} from '../../ops/trading-replica-vpc/private-origin.mjs';

export const PROXY_NAME='mkety-trading-replica-pgbouncer-vpc';
export const PROXY_HOSTNAME='trading-db-runtime.mkety.com';
export function assertProxyOrigin({host,port,user,database,password}){
 if(typeof host!=='string'||!/^([a-zA-Z0-9][a-zA-Z0-9.-]{0,252})$/.test(host)||port!==5432||user!=='trading_replica_vpc'||database!=='mkety'||! /^[a-f0-9]{64}$/.test(password))throw Error('restricted proxy identity gate');
}
export function assertOriginCertificate(pem,root,key){
 const c=new X509Certificate(pem),ca=new X509Certificate(root);
 const now=Date.now();
 if(!ca.ca||Date.parse(ca.validTo)<=now||Date.parse(ca.validFrom)>now||!c.verify(ca.publicKey)||!c.checkHost(PROXY_HOSTNAME,{wildcards:false})||Date.parse(c.validFrom)>now||Date.parse(c.validTo)<=now||!c.checkPrivateKey(createPrivateKey(key)))throw Error('proxy origin certificate verification failed');
}
export async function createProxy({cool,accountToken,project,server,environment,sha,runId,dbUrl,password,pause,state,mask=()=>{}}){
 const upstream=new URL(dbUrl),host=upstream.hostname,port=Number(upstream.port||5432);
 assertProxyOrigin({host,port,user:'trading_replica_vpc',database:decodeURIComponent(upstream.pathname.slice(1)),password});
 const resolverName='trading-replica-proxy-resolver-'+runId;
 state.phase='certificate';state.proxyName=PROXY_NAME;state.resolverName=resolverName;
 const api='https://api.cloudflare.com/client/v4/certificates';
 const dir=fs.mkdtempSync(join(tmpdir(),'trading-origin-ca-'));
 try{
  const keyPath=join(dir,'key.pem'),csrPath=join(dir,'csr.pem');
  const gen=spawnSync('openssl',['req','-new','-newkey','rsa:2048','-nodes','-keyout',keyPath,'-out',csrPath,'-subj','/CN='+PROXY_HOSTNAME,'-addext','subjectAltName=DNS:'+PROXY_HOSTNAME],{stdio:'ignore',timeout:30000});
  if(gen.status!==0)throw Error('origin CSR generation failed');
  const key=fs.readFileSync(keyPath,'utf8'),csr=fs.readFileSync(csrPath,'utf8');
  const res=await fetch(api,{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+accountToken,'Content-Type':'application/json'},body:JSON.stringify({csr,hostnames:[PROXY_HOSTNAME],request_type:'origin-rsa',requested_validity:5475}),signal:AbortSignal.timeout(30000)});
  const body=await res.json().catch(()=>null);
  if(!res.ok||body?.success!==true||! /^[a-zA-Z0-9-]{8,128}$/.test(body.result?.id||'')||typeof body.result?.certificate!=='string')throw Error('origin certificate registration failed HTTP '+res.status);
  state.originCertificate=body.result.id;
  const rootRes=await fetch('https://developers.cloudflare.com/ssl/static/origin_ca_rsa_root.pem',{redirect:'error',signal:AbortSignal.timeout(30000)});
  if(!rootRes.ok)throw Error('origin CA root unavailable');
  const root=await rootRes.text(),pem=body.result.certificate;
  assertOriginCertificate(pem,root,key);
  const b64=x=>Buffer.from(x).toString('base64');
  const key64=b64(key);mask(key64);
  const appBase={project_uuid:project,server_uuid:server,environment_uuid:environment,git_repository:'https://github.com/MketyDigital/Trading',git_branch:'main',git_commit_sha:sha,build_pack:'dockerfile',autogenerate_domain:false,connect_to_docker_network:true,instant_deploy:false};
  const validApp=x=>typeof x==='string'&&/^[a-z0-9-]{8,64}$/i.test(x);
  async function deploy(app){
   const dep=(await cool('/deploy?uuid='+app+'&force=true','POST'))?.deployments?.[0]?.deployment_uuid;
   if(!validApp(dep))throw Error('proxy deployment identity missing');
   for(let i=0;i<80;i++){
    const s=String((await cool('/deployments/'+dep)).status||'').toLowerCase();
    if(['finished','success','successful','succeeded','completed'].includes(s))return;
    if(['failed','failure','error','cancelled','canceled'].includes(s))throw Error('proxy deployment failed');
    await pause(5000);
   }throw Error('proxy deployment timed out');
  }
  async function env(app,key,value){
   await cool('/applications/'+app+'/envs','POST',{key,value,is_preview:false,is_literal:true,is_multiline:false,is_shown_once:true});
  }
  state.phase='proxy_create';state.proxyAttempt=true;
  const p=await cool('/applications/public','POST',{...appBase,name:PROXY_NAME,custom_internal_name:PROXY_NAME,dockerfile_location:'/ops/trading-replica-proxy/Dockerfile',ports_exposes:'6432',description:'Restricted Trading replica verified TLS proxy'});
  if(!validApp(p?.uuid))throw Error('proxy identity unavailable');
  state.proxy=p.uuid;
  await cool('/applications/'+state.proxy+'/storages','POST',{type:'file',is_host_file:true,fs_path:'/data/coolify/ssl/coolify-ca.crt',mount_path:'/etc/mkety/coolify-ca.crt'});
  for(const [k,v] of Object.entries({DB_INTERNAL_HOST:host,DB_INTERNAL_PORT:String(port),DB_NAME:'mkety',DB_USER:'trading_replica_vpc',DB_PASSWORD:password,DB_HOSTNAME:PROXY_HOSTNAME,ORIGIN_CERT_B64:b64(pem),ORIGIN_KEY_B64:key64,ORIGIN_ROOT_B64:b64(root)}))await env(state.proxy,k,v);
  state.phase='proxy_deploy';await deploy(state.proxy);
  state.phase='proxy_local_tls';
  let ready=false;
  for(let i=0;i<36;i++){
   const logs=String((await cool('/applications/'+state.proxy+'/logs?lines=100&show_timestamps=false')).logs||'');
   state.checks={upstream:logs.includes('MKETY_PGBOUNCER_V2_UPSTREAM_VERIFY_OK=true'),clientTls:logs.includes('MKETY_PGBOUNCER_V2_CLIENT_TLS_OK=true'),query:logs.includes('MKETY_PGBOUNCER_V2_QUERY_OK=true'),ready:logs.includes('MKETY_PGBOUNCER_V2_READY=true')};
   if(Object.values(state.checks).every(Boolean)){ready=true;break;}
   await pause(5000);
  }
  if(!ready)throw Error('restricted proxy local TLS proof failed');
  state.proxyVerified=true;
  state.phase='resolver_create';state.resolverAttempt=true;
  const d=await cool('/applications/public','POST',{...appBase,name:resolverName,dockerfile_location:'/ops/trading-replica-proxy/Dockerfile.resolver',ports_exposes:'3000',description:'Temporary private Trading proxy resolver'});
  if(!validApp(d?.uuid))throw Error('resolver identity unavailable');
  state.resolver=d.uuid;
  await env(state.resolver,'TARGET_HOST',PROXY_NAME);
  state.phase='resolver_deploy';await deploy(state.resolver);
  state.phase='resolver_lookup';
  for(let i=0;i<24;i++){
   const logs=String((await cool('/applications/'+state.resolver+'/logs?lines=100&show_timestamps=false')).logs||'');
   const ip=privateIpv4(logs.match(/(?:^|\n)TRADING_PROXY_PRIVATE_IPV4=([0-9.]+)(?:\r?\n|$)/)?.[1]);
   if(ip)return ip;
   if(logs.includes('TRADING_PROXY_RESOLUTION_FAILED'))throw Error('proxy private resolution failed');
   await pause(3000);
  }
  throw Error('proxy private address unavailable');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
}
