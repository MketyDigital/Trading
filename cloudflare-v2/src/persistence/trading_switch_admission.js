// Explicit planned-switch admission mode. No DB or DO calls on the normal
// path, no persistent operational logs, no new queue or storage resources.
export const switchAdmissionPaused=env=>env?.TRADING_STORAGE_SWITCH_PAUSED==='true';
export function allowsPausedTradingRequest(request){
 const path=new URL(request.url).pathname;
 const method=request.method;
 // These are the only verified routes allowed during the pause. Internal
 // source ingestion authenticates the existing transport token and only
 // enqueues, so existing native Telegram intake remains available.
 if(path==='/api/v1/internal/source-event')return method==='POST';
 return (method==='GET'||method==='HEAD')&&['/','/api/v1/health','/mkety-admin/access-codes','/mkety-admin/access-codes/','/mkety-admin/operations','/mkety-admin/operations/'].includes(path);
}
export function pausedTradingResponse(){
 return new Response(JSON.stringify({ok:false,reason:'TRADING_STORAGE_SWITCH_PAUSED',retryable:true}),{status:503,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Retry-After':'15'}});
}
export function deferPausedTradingQueue(batch){
 const messages=Array.isArray(batch?.messages)?batch.messages:[];
 for(const message of messages)message.retry({delaySeconds:60});
 return {processed:messages.length,acknowledged:0,retried:messages.length,reason:'TRADING_STORAGE_SWITCH_PAUSED'};
}
