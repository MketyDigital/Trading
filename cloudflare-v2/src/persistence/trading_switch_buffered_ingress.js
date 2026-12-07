import {createPostgresTradingDatabase} from './postgres_database.js';
import {decryptSecret} from '../security/secret_box.js';
import {verifySignedSourcePayload} from '../security/source_auth.js';
import {authorizeMtprotoEvent} from '../sources/mtproto/external_policy.js';
import {authorizeTelegramBotEvent} from '../sources/telegram_bot_policy.js';
import {normalizeTradingEvent} from '../events/trading_event.js';
import {createSourceEventQueue} from '../sources/source_event_queue.js';
import {handleTelegramBotWebhookRequest} from '../http/telegram_bot_webhook.js';
import {handleExternalMtprotoEndpointRequest} from '../http/external_mtproto_endpoint.js';
import {handleExternalMtprotoCollectorRequest} from '../http/external_mtproto_collector_endpoint.js';
import {switchAdmissionPaused} from './trading_switch_admission.js';
const SOURCE_FIELDS='id,workspace_id,source_type,source_instance_id,source_family,provider_type,external_identity,config,settings,secret_ciphertext,is_active';
const json=(status,body)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}});
const reject=(status,reason)=>json(status,{ok:false,reason});
const rawLimit=96*1024;
const clean=x=>String(x??'').trim();
function decode(row){if(!row)return null;const x={...row};for(const key of ['config','settings','metadata'])if(typeof x[key]==='string')x[key]=JSON.parse(x[key]);return x;}
export function isBufferedSwitchIngress(request){
 const path=new URL(request.url).pathname;
 return request.method==='POST'&&(path==='/api/v1/events'||/^\/api\/v1\/external\/mtproto\/[^/]+(?:\/[^/]+)?$/.test(path)||/^\/api\/v1\/webhooks\/telegram-bot\/[^/]+$/.test(path));
}
// Read authentication policy from the deployment's source database. While
// paused, authority may have moved exactly one epoch. Both sides must have
// been reconciled and business writes frozen before the handoff; this narrow
// read path never creates a writable persistence runtime.
export async function createSwitchIngressReader(env,{postgresDatabase=null,decrypt=decryptSecret}={}){
 if(!switchAdmissionPaused(env)||!env.TRADING_MASTER_KEY)throw Error('Paused source reader unavailable');
 const kind=env.TRADING_STORAGE_AUTHORITY,epoch=Number(env.TRADING_STORAGE_AUTHORITY_EPOCH);
 if(!['d1','postgres'].includes(kind)||!Number.isSafeInteger(epoch)||epoch<1)throw Error('Invalid switch ingress authority');
 const d1=kind==='d1';let pg=postgresDatabase;
 try{
  if(!d1&&!pg)pg=await createPostgresTradingDatabase(env.TRADING_PG,{lazy:true});
  const name=t=>d1?(t==='runtime_controls'?'trading_runtime_controls':t):'trading_storage.'+t;
  const read=async(sql,params=[])=>{
   if(d1){const stmt=env.DB.prepare(sql);const r=await(params.length?stmt.bind(...params):stmt).all();if(r.success===false||!Array.isArray(r.results))throw Error('Source read failed');return r.results;}
   return (await pg.query(sql,params)).rows;
  };
  const first=async(sql,params=[])=>(await read(sql,params))[0]??null;
  const flag=d1?'1':'true',bind=d1?'?':'$1';
  const assertReadable=async()=>{
   const c=await first('SELECT active_authority,authority_epoch,writes_fenced FROM '+(d1?'trading_storage_control':'trading_storage.authority_control')+' WHERE singleton_id=1');
   const n=Number(c?.authority_epoch);
   // Same epoch must designate this source. Only an already fenced previous
   // authority can be used during the single next-epoch deployment gap.
   const normal=n===epoch&&c.active_authority===kind;
   const next=n===epoch+1&&c.active_authority===(d1?'postgres':'d1')&&(c.writes_fenced===true||Number(c.writes_fenced)===1);
   if(!normal&&!next)throw Error('Stale switch ingress reader');
   const access=await first("SELECT enabled FROM "+name('runtime_controls')+" WHERE control_key='trading_access_enabled'");
   if(access?.enabled!==true&&access?.enabled!==1)throw Error('Trading access disabled');
  };
  await assertReadable();
  const load=async(id)=>{
   const row=decode(await first('SELECT '+SOURCE_FIELDS+' FROM '+name('source_connections')+' WHERE id='+bind+' AND is_active='+flag+' LIMIT 1',[String(id)]));
   if(!row?.id||!row.secret_ciphertext)return null;
   const secret=await decrypt(row.secret_ciphertext,env.TRADING_MASTER_KEY);delete row.secret_ciphertext;
   return {...row,secret,config:row.config||{},settings:row.settings||{}};
  };
  return {
   assertReadable,
   getActiveSource:load,
   async getActiveTelegramBotSourceByPublicHandle(handle){return decode(await first("SELECT id,workspace_id,source_family,provider_type,config,secret_ciphertext FROM "+name('source_connections')+" WHERE public_source_handle="+bind+" AND is_active="+flag+" AND provider_type='telegram_bot_api' AND source_family='telegram' LIMIT 1",[handle]));},
   async resolveCollector(token){const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token));const hash=[...new Uint8Array(digest)].map(v=>v.toString(16).padStart(2,'0')).join('');return decode(await first('SELECT id,metadata,is_active FROM '+name('trading_ingress_collectors')+' WHERE token_hash='+bind+' AND is_active='+flag+' LIMIT 1',[hash]));},
   async resolveSourcesForChat(chatId,collector){
    const sources=await read("SELECT "+SOURCE_FIELDS+" FROM "+name('source_connections')+" WHERE provider_type='external_mtproto' AND is_active="+flag);
    const identity=clean(collector?.metadata?.external_identity??collector?.metadata?.externalIdentity);
    const results=[];
    for(const item of sources){const row=decode(item);if(identity&&row.external_identity&&clean(row.external_identity)!==identity)continue;
     if(!authorizeMtprotoEvent({source:row,input:{metadata:{native_identity:{chat_id:chatId,message_id:'probe'}}}}).ok)continue;
     if(!row.secret_ciphertext)continue;
     const secret=await decrypt(row.secret_ciphertext,env.TRADING_MASTER_KEY);delete row.secret_ciphertext;results.push({...row,secret});}
    return results;
   },
   async close(){if(!postgresDatabase&&pg)await pg.close();}
  };
 }catch(e){if(!postgresDatabase&&pg)await pg.close().catch(()=>{});throw e;}
}
async function limitedBody(request){
 const reader=request.body?.getReader();if(!reader)return '';
 const decoder=new TextDecoder();let result='',size=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>rawLimit){await reader.cancel();throw Error('SOURCE_QUEUE_BODY_TOO_LARGE');}result+=decoder.decode(value,{stream:true});}return result+decoder.decode();}
 finally{reader.releaseLock();}
}
async function bufferSigned(request,env,reader,now){
 const id=request.headers.get('X-Mkety-Source-Id'),timestamp=request.headers.get('X-Mkety-Timestamp'),signature=request.headers.get('X-Mkety-Signature');
 if(!id||!timestamp||!signature)return reject(401,'MISSING_SOURCE_AUTH_HEADERS');
 const source=await reader.getActiveSource(id);
 if(!source?.secret)return reject(401,'UNKNOWN_OR_INACTIVE_SOURCE');
 if(source.provider_type!=='external_mtproto')return reject(503,'SWITCH_SOURCE_TYPE_NOT_BUFFERED');
 let rawBody;try{rawBody=await limitedBody(request);}catch{return reject(413,'SOURCE_QUEUE_BODY_TOO_LARGE');}
 const auth=await verifySignedSourcePayload({rawBody,sourceId:id,timestamp,signature,secret:source.secret,nowMs:now()});
 if(!auth.ok)return reject(401,auth.reason);
 let input;try{input=JSON.parse(rawBody);}catch{return reject(400,'INVALID_JSON');}
 const policy=authorizeMtprotoEvent({source,input});if(!policy.ok)return reject(policy.status,policy.reason);
 const bot=authorizeTelegramBotEvent({source,input});if(!bot.ok)return reject(bot.status,bot.reason);
 const normalized=normalizeTradingEvent({...input,workspace_hint:source.workspace_id,source:{type:source.source_type,instance_id:source.source_instance_id,external_id:input?.source?.external_id??input?.source_external_id??null}},{requireIdentity:true});
 if(!normalized.ok)return reject(400,'INVALID_TRADING_EVENT');
 await reader.assertReadable();
 await createSourceEventQueue({queue:env.SOURCE_EVENT_QUEUE}).enqueueAuthenticatedRawEvent(source,rawBody);
 return json(202,{ok:true,queued:true});
}
export async function handleBufferedSwitchIngress(request,env,{readerFactory=createSwitchIngressReader,now=Date.now}={}){
 if(!switchAdmissionPaused(env)||!isBufferedSwitchIngress(request))return reject(503,'TRADING_STORAGE_SWITCH_PAUSED');
 let reader;
 try{
  reader=await readerFactory(env);
  const path=new URL(request.url).pathname;
  if(path==='/api/v1/events')return await bufferSigned(request,env,reader,now);
  if(/^\/api\/v1\/webhooks\/telegram-bot\/[^/]+$/.test(path)){
   return await handleTelegramBotWebhookRequest(request,env,{sourceStore:reader,maxBodyBytes:rawLimit,enqueueSourceEvent:async(source,event)=>{await reader.assertReadable();return createSourceEventQueue({queue:env.SOURCE_EVENT_QUEUE}).enqueueSourceEvent(source,event);}});
  }
  // Reuse existing source-specific token and canonical lineage parsing.
  // Explicit token required here; never expand the legacy tokenless route.
  if(/^\/api\/v1\/external\/mtproto\/collect(?:\/[^/]+)?$/.test(path)){
   return await handleExternalMtprotoCollectorRequest(request,env,{resolveCollector:t=>reader.resolveCollector(t),resolveSourcesForChat:(chat,collector)=>reader.resolveSourcesForChat(chat,collector),eventsHandler:r=>bufferSigned(r,env,reader,now),nowMs:now});
  }
  if(!/^\/api\/v1\/external\/mtproto\/[^/]+\/[^/]+$/.test(path)&&!/^Bearer\s+\S/i.test(request.headers.get('Authorization')||'')&&!clean(request.headers.get('X-Mkety-Source-Secret')))return reject(401,'EXTERNAL_MTPROTO_TOKEN_REQUIRED');
  return await handleExternalMtprotoEndpointRequest(request,env,{resolveActiveSource:id=>reader.getActiveSource(id),eventsHandler:r=>bufferSigned(r,env,reader,now),nowMs:now});
 }catch(e){return reject(e?.message==='SOURCE_QUEUE_BODY_TOO_LARGE'?413:503,e?.message==='SOURCE_QUEUE_BODY_TOO_LARGE'?'SOURCE_QUEUE_BODY_TOO_LARGE':'TRADING_SWITCH_INGRESS_UNAVAILABLE');}
 finally{await reader?.close?.().catch(()=>{});}
}
