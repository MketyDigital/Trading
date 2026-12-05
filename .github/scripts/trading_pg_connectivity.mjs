import fs from 'node:fs';
const {CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:token,OCI_COOLIFY_URL:coolifyUrl,OCI_COOLIFY_TOKEN:coolifyToken}=process.env;
if(!/^[a-f0-9]{32}$/i.test(account||'')||!token)throw Error('Cloudflare credentials missing');
const config=fs.readFileSync('cloudflare-v2/wrangler.toml','utf8');
const section=config.split('[[hyperdrive]]')[1]?.split('\n[[')[0]||'';
const id=section.match(/^id\s*=\s*"([a-f0-9]{32})"/m)?.[1];
if(!id||!/^binding\s*=\s*"TRADING_PG"/m.test(section))throw Error('Trading Hyperdrive binding missing');
const root='https://api.cloudflare.com/client/v4/accounts/'+account;
const report={generatedAt:new Date().toISOString()};
async function get(path){
 try{
  const res=await fetch(root+path,{headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(20000)});
  const body=await res.json();
  return {ok:res.ok&&body.success===true,status:res.status,result:body.result,codes:(body.errors||[]).map(x=>x.code).filter(Number.isFinite)};
 }catch{return {ok:false,status:0,codes:[]};}
}
const safe=x=>({ok:x.ok,status:x.status,codes:x.codes});
const hd=await get('/hyperdrive/configs/'+id);
const origin=hd.result?.origin;
report.hyperdrive={...safe(hd),expectedResource:hd.result?.name==='mkety-production-db'&&origin?.database==='mkety',accessConfigured:!!origin?.access_client_id,vpcConfigured:!!origin?.vpc_service_id,lastRestart:hd.result?.last_restart_time??null};
if(!report.hyperdrive.expectedResource)throw Error('Expected private production Hyperdrive identity not confirmed');
const [tunnels,serviceTokens,bindings]=await Promise.all([get('/cfd_tunnel?is_deleted=false&per_page=100'),get('/access/service_tokens?per_page=100'),get('/workers/scripts/mkety-copier-engine/settings')]);
const tunnel=(Array.isArray(tunnels.result)?tunnels.result:[]).filter(t=>t.name==='mkety-production-vpc');
report.tunnel={...safe(tunnels),matchCount:tunnel.length,status:tunnel[0]?.status??null,activeConnections:tunnel[0]?.connections?.length??null};
const matching=(Array.isArray(serviceTokens.result)?serviceTokens.result:[]).filter(t=>t.client_id===origin?.access_client_id);
const expires=matching[0]?.expires_at??null;
report.accessToken={...safe(serviceTokens),matchCount:matching.length,expiresAt:expires,expired:expires?Date.parse(expires)<=Date.now():null};
report.workerBinding={...safe(bindings),matches:(bindings.result?.bindings||[]).some(b=>b.name==='TRADING_PG'&&b.type==='hyperdrive'&&b.id===id)};
if(tunnel.length===1&&/^[0-9a-f-]{36}$/i.test(tunnel[0].id||'')){
 const c=await get('/cfd_tunnel/'+tunnel[0].id+'/configurations');
 const ingress=c.result?.config?.ingress||[];
 const host=String(origin?.host||'').toLowerCase();
 const matches=ingress.filter(x=>String(x.hostname||'').toLowerCase()===host);
 report.tunnelRoute={...safe(c),matchingHost:matches.length,privateTcpRoute:matches.some(x=>/^tcp:\/\//i.test(x.service||''))};
}
if(coolifyUrl&&coolifyToken){
 let stage='url',httpStatus=null;
 try{
 const base=new URL(coolifyUrl.trim());
 if(base.protocol!=='https:'||base.username||base.password||base.search||base.hash)throw Error('Invalid Coolify API URL');
 const api=base.toString().replace(/\/$/,'').replace(/\/api\/v1$/,'')+'/api/v1';
 stage='request';
 // Never forward management credentials across a redirect.
 const res=await fetch(api+'/databases/hgxwkiyxgbmb2i3pl57kmxc8',{redirect:'manual',headers:{Authorization:'Bearer '+coolifyToken.trim(),Accept:'application/json'},signal:AbortSignal.timeout(20000)});
 httpStatus=res.status;
 if(!res.ok){
 report.coolify={ok:false,status:httpStatus,reason:httpStatus>=300&&httpStatus<400?'redirect':httpStatus===401?'unauthorized':httpStatus===403?'forbidden':'http_error'};
 }else{
 stage='response';
 const payload=await res.json(),db=payload?.database??payload?.data??payload?.result??payload;
 report.coolify={ok:db?.name==='mkety-postgres',status:httpStatus,expectedResource:db?.name==='mkety-postgres',databaseStatus:typeof db?.status==='string'&&/^[a-zA-Z0-9: _-]{1,80}$/.test(db.status)?db.status:null,isPublic:typeof db?.is_public==='boolean'?db.is_public:null};
 }
 }catch(error){
 const code=String(error?.cause?.code||error?.code||'');
 const reason=stage==='url'?'invalid_url':stage==='response'?'invalid_json_response':error?.name==='TimeoutError'||/TIMEOUT|ETIMEDOUT/.test(code)?'timeout':/ENOTFOUND|EAI_AGAIN/.test(code)?'dns':/CERT|SSL|TLS/.test(code)?'tls':code==='ECONNREFUSED'?'refused':code==='ECONNRESET'?'reset':'network_error';
 report.coolify={ok:false,status:httpStatus,stage,reason};
 }
}else report.coolify={ok:false,reason:'credential_unavailable'};
// Independently classify the exact permissions needed for a separate
// Trading VPC candidate. Never return raw certificate or origin payloads.
const permissionChecks=await Promise.all([
 ['hyperdrive_configs','/hyperdrive/configs?per_page=100'],
 ['vpc_services','/connectivity/directory/services'],
 ['mtls_certificates','/mtls_certificates?per_page=100'],
 ['tunnel_inventory','/cfd_tunnel?is_deleted=false&per_page=100']
].map(async ([name,path])=>[name,safe(await get(path))]));
report.candidatePermissionReads=Object.fromEntries(permissionChecks);
console.log('Private PostgreSQL connectivity metadata (no credentials, hosts or IDs): '+JSON.stringify(report));
fs.writeFileSync('trading-pg-connectivity.json',JSON.stringify(report,null,2)+'\n');
