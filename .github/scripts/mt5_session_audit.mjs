import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {decryptConnectionCredentials} from '../../cloudflare-v2/src/security/connection_credentials.js';
import {verifyMt5ConnectionToken} from '../../ctrader-cbot-gateway/src/mt5_protocol.js';

const text=v=>String(v??'').trim();
const bool=v=>v===true||v===1||v==='1';
function gateway(value){
 const u=new URL(value);
 if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash||u.pathname!=='/')throw Error('INVALID_GATEWAY');
 return u.origin;
}
export async function inspectSession(row,{masterKey,signingKey,controlSecret,gatewayUrl,fetchFn=fetch,now=Date.now()}){
 const result={platform:text(row.platform).toLowerCase(),active:bool(row.is_active),executionEnabled:bool(row.execution_enabled),open:Number(row.open_legs||0),pending:Number(row.pending_legs||0)};
 if(result.platform!=='mt5'||row.provider_mode!=='mt5_connector')return {...result,session:'OTHER_PROVIDER'};
 let credentials;
 try{credentials=await decryptConnectionCredentials('mt5_connector',row.credential_ciphertext,masterKey);}
 catch{return {...result,session:'CREDENTIAL_DECRYPT_FAILED'};}
 let configured,stored;
 try{configured=gateway(gatewayUrl);stored=gateway(credentials.gatewayUrl);}
 catch{return {...result,session:'GATEWAY_URL_INVALID'};}
 result.storedGatewayMatches=stored===configured;
 result.storedControlMatches=controlSecret?text(credentials.controlSecret)===text(controlSecret):null;
 if(signingKey){
   const verified=verifyMt5ConnectionToken(credentials.connectionToken,signingKey,now);
   result.storedPairToken=verified.ok?(verified.accountRowId===String(row.id)?'VALID':'ROW_MISMATCH'):verified.reason;
 }else{
   // No signing key in this CI environment: report only unverified expiry
   // metadata, never authenticate or trust an unsigned token claim.
   try{
     const [prefix,payload,signature,extra]=text(credentials.connectionToken).split('.');
     if(!['mt5v1','mt5r1'].includes(prefix)||!payload||!signature||extra)throw Error('bad token');
     const decoded=JSON.parse(Buffer.from(payload,'base64url').toString('utf8'));
     const expiry=Number(decoded.e);
     if(decoded.v!==1||decoded.p!=='mt5'||String(decoded.a)!==String(row.id)||!Number.isFinite(expiry))throw Error('bad claim');
     result.storedPairToken=expiry<now?'UNVERIFIED_EXPIRED_CLAIM':'UNVERIFIED_UNEXPIRED_CLAIM';
   }catch{result.storedPairToken='UNVERIFIED_TOKEN_FORMAT';}
 }
 if(!result.storedGatewayMatches&&!controlSecret)return {...result,session:'STORED_GATEWAY_DRIFT_NO_PROBE'};
 const probeSecret=controlSecret||credentials.controlSecret;
 if(!probeSecret)return {...result,session:'CONTROL_CREDENTIAL_MISSING'};
 // Never send a secret to an unverified stored endpoint. The current
 // configured gateway is the only allowed host for this read-only probe.
 try{
   const response=await fetchFn(configured+'/v1/mt5-connections/'+encodeURIComponent(row.id),{method:'GET',redirect:'error',headers:{Authorization:'Bearer '+probeSecret,Accept:'application/json'},signal:AbortSignal.timeout(8000)});
   const body=await response.json();
   if(response.status===404&&body?.reason==='MT5_CONNECTOR_OFFLINE')return {...result,session:'OFFLINE'};
   if(response.status===401)return {...result,session:'CONTROL_UNAUTHORIZED'};
   if(!response.ok||body?.online!==true||String(body.accountRowId)!==String(row.id))return {...result,session:'UNVERIFIED'};
   const identity=body.identity;
   const matched=text(identity?.accountNumber)===text(row.account_id)&&text(identity?.serverName)===text(row.server_name)&&identity?.isLive===(text(row.environment).toLowerCase()==='live');
   const age=now-Number(body.lastHeartbeatAt);
   return {...result,session:matched?'ONLINE_IDENTITY_MATCH':'ONLINE_IDENTITY_MISMATCH',heartbeat:!Number.isFinite(age)||age<0?'UNKNOWN':age<=60000?'RECENT':'STALE'};
 }catch{return {...result,session:'GATEWAY_REQUEST_FAILED'};}
}

async function main(){
 const env=process.env;
 for(const name of ['CLOUDFLARE_API_TOKEN','CLOUDFLARE_ACCOUNT_ID','TRADING_MASTER_KEY'])if(!env[name])throw Error('AUDIT_CONFIGURATION_MISSING');
 const config=readFileSync(new URL('../../cloudflare-v2/wrangler.toml',import.meta.url),'utf8');
 const configuredGateway=env.CTRADER_CBOT_GATEWAY_URL||config.match(/^CTRADER_CBOT_GATEWAY_URL\s*=\s*"([^"]+)"$/m)?.[1];
 if(!configuredGateway)throw Error('GATEWAY_CONFIGURATION_MISSING');
 gateway(configuredGateway);
 const block=config.match(/\[\[d1_databases\]\]([\s\S]*?)(?=\n\[\[|$)/)?.[1]||'';
 const name=block.match(/database_name\s*=\s*"([^"]+)"/)?.[1],id=block.match(/database_id\s*=\s*"([^"]+)"/)?.[1];
 if(name!=='trading-staging'||!/^[a-f0-9-]{36}$/i.test(id||''))throw Error('DATABASE_BINDING_MISMATCH');
 const url='https://api.cloudflare.com/client/v4/accounts/'+encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID)+'/d1/database/'+encodeURIComponent(id)+'/query';
 const select=async sql=>{
  if(!/^SELECT\b/i.test(sql))throw Error('READ_ONLY_REQUIRED');
  const response=await fetch(url,{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+env.CLOUDFLARE_API_TOKEN,'content-type':'application/json'},body:JSON.stringify({sql}),signal:AbortSignal.timeout(30000)});
  if(!response.ok)throw Error('DATABASE_READ_FAILED');
  const data=await response.json(),result=data.result?.[0];
  if(!data.success||!result?.success||Number(result.meta?.rows_written||0)!==0)throw Error('DATABASE_READ_FAILED');
  return result.results||[];
 };
 const authority=await select("SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage_control WHERE singleton_id=1");
 if(authority.length!==1||authority[0].active_authority!=='d1'||Number(authority[0].writes_fenced)!==0)throw Error('D1_AUTHORITY_NOT_VERIFIED');
 const accounts=await select("SELECT a.id,a.platform,a.provider_mode,a.account_id,a.server_name,a.environment,a.is_active,a.execution_enabled,a.credential_ciphertext,COALESCE(x.open_legs,0) AS open_legs,COALESCE(x.pending_legs,0) AS pending_legs FROM trade_accounts a LEFT JOIN (SELECT g.trade_account_id,g.workspace_id,SUM(CASE WHEN l.status='OPEN' THEN 1 ELSE 0 END) AS open_legs,SUM(CASE WHEN l.status='PENDING' THEN 1 ELSE 0 END) AS pending_legs FROM position_groups g JOIN position_legs l ON l.position_group_id=g.id AND l.workspace_id=g.workspace_id WHERE l.status IN ('OPEN','PENDING') GROUP BY g.trade_account_id,g.workspace_id) x ON x.trade_account_id=a.id AND x.workspace_id=a.workspace_id WHERE a.is_active=1 OR x.open_legs>0 OR x.pending_legs>0 ORDER BY a.id LIMIT 101");
 if(accounts.length>100)throw Error('ACCOUNT_AUDIT_LIMIT');
 let i=0;
 for(const row of accounts){
  const result=await inspectSession(row,{masterKey:env.TRADING_MASTER_KEY,signingKey:env.CBOT_TOKEN_SIGNING_KEY,controlSecret:env.CBOT_CONTROL_SECRET,gatewayUrl:configuredGateway});
  console.log(JSON.stringify({account:'ACCOUNT_'+(++i),...result}));
 }
 console.log(JSON.stringify({stage:'session-audit-complete',accounts:accounts.length,databaseWrites:0,brokerCommands:0}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{
 const labels=new Set(['AUDIT_CONFIGURATION_MISSING','GATEWAY_CONFIGURATION_MISSING','INVALID_GATEWAY','DATABASE_BINDING_MISMATCH','READ_ONLY_REQUIRED','DATABASE_READ_FAILED','D1_AUTHORITY_NOT_VERIFIED','ACCOUNT_AUDIT_LIMIT']);
 console.error('READ_ONLY_SESSION_AUDIT_FAILED:'+ (labels.has(error?.message)?error.message:'UNEXPECTED_FAILURE'));
 process.exitCode=1;
});
