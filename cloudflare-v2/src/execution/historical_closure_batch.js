import { createProductionExecutionDependencies } from './production_execution_deps_unified.js';
import { classifyBrokerPositionActivity } from './broker_tp_fill_detection.js';

const text=v=>String(v??'').trim();
// Only fixed diagnostic labels can leave the Worker. Never return raw
// provider error messages, identifiers, credentials or response bodies.
function safeFailure(error){
 const message=text(error?.message);
 const labels=[
 ['MT5_CONNECTOR_NOT_CONNECTED',/not synchronized and connected/i],
 ['BROKER_CREDENTIALS_UNAVAILABLE',/credentials are unavailable/i],
 ['CONNECTOR_GATEWAY_CONFIG',/gateway URL|control credential/i],
 ['CONNECTOR_ACCOUNT_IDENTITY_MISMATCH',/broker account identity mismatch/i],
 ['CONNECTOR_SERVER_IDENTITY_MISMATCH',/broker server identity mismatch/i],
 ['CONNECTOR_OFFLINE_OR_IDENTITY_MISMATCH',/identity mismatch or offline/i],
 ['CONNECTOR_IDENTITY_UNAVAILABLE',/identity is unavailable/i],
 ['MT5_POSITION_CLOSE_STATUS_TIMEOUT',/MT5_POSITION_CLOSE_STATUS_TIMEOUT|close history request failed$/i],
 ['MT5_POSITION_HISTORY_UNCERTAIN',/MT5_POSITION_HISTORY_UNCERTAIN/i],
 ['MT5_POSITION_QUERY_UNCERTAIN',/MT5_POSITION_QUERY_UNCERTAIN/i],
 ['MT5_CONNECTOR_OFFLINE',/MT5_CONNECTOR_OFFLINE/i],
 ['BROKER_POSITION_ID_INVALID',/position id must be numeric|BROKER_POSITION_ID_INVALID|MT5_POSITION_ID_INVALID/i],
 ['BROKER_HTTP_404',/request failed: 404\b/i],
 ['BROKER_HTTP_401',/request failed: 401\b/i],
 ['BROKER_HTTP_403',/request failed: 403\b/i],
 ['BROKER_HTTP_504',/request failed: 504\b/i],
 ['BROKER_INVALID_JSON',/invalid JSON/i],
 ['BROKER_REQUEST_FAILED',/request failed/i],
 ['WORKSPACE_MISMATCH',/workspace mismatch/i],
 ];
 return labels.find(([_,pattern])=>pattern.test(message))?.[0]||'UNCLASSIFIED_FAILURE';
}
function snapshotIdentity(account,c,snapshot){
 const environment=text(account.environment).toLowerCase();
 return Boolean(snapshot&&['demo','live'].includes(environment)
   &&text(snapshot.accountId)&&text(snapshot.accountId)===text(account.account_id??account.brokerAccountId)
   &&text(snapshot.serverName)&&text(snapshot.serverName)===text(account.server_name??account.serverName)
   &&text(snapshot.environment).toLowerCase()===environment&&snapshot.isLive===(environment==='live')
   &&text(snapshot.positionId)===c.brokerPositionId);
}
async function applyStateOnly(env,candidate,snapshot,observedAt){
 const token=text(env.TRADE_STATE_INTERNAL_TOKEN), ns=env.TRADE_STATE_NAMESPACE;
 if(!token||!ns?.idFromName||!ns?.get)throw Error('TRADE_STATE_UNAVAILABLE');
 const stub=ns.get(ns.idFromName(candidate.workspaceId));
 const response=await stub.fetch('https://trade-state.internal/groups/'+encodeURIComponent(candidate.groupId)+'/legs/'+encodeURIComponent(candidate.legId)+'/reconcile-historical-closure',{
   method:'POST',headers:{'content-type':'application/json','x-mkety-internal-token':token,'x-mkety-workspace-id':candidate.workspaceId},
   body:JSON.stringify({tradeAccountId:candidate.tradeAccountId,brokerPositionId:candidate.brokerPositionId,snapshot,observedAt})
 });
 if(!response.ok)throw Error('STATE_REPAIR_FAILED');
 return response.json();
}

// Invoked only by the authenticated owner endpoint, never by a cron or
// normal signal. The caller supplies row IDs from a finite manifest, never
// broker evidence. No execution, delivery, or management methods are called.
export async function runHistoricalClosureBatch({env,persistenceRuntime,body,dependenciesFactory=createProductionExecutionDependencies,apply=applyStateOnly,clock=Date.now}){
 const store=persistenceRuntime?.tradeState;
 if(env.BROKER_ACTIVITY_HISTORICAL_REPAIR_ENABLED!=='true'||!store?.listHistoricalRepairManifestPage)throw Error('HISTORICAL_REPAIR_DISABLED');
 if(body.mode==='discover'){
   const page=await store.listHistoricalRepairManifestPage({afterId:body.afterId??null,pageSize:100});
   return {ok:true,manifest:page.candidates.map(c=>({rowId:c.rowId,workspaceId:c.workspaceId,groupId:c.groupId,legId:c.legId,tradeAccountId:c.tradeAccountId,brokerPositionId:c.brokerPositionId,openedAt:Number.isFinite(c.openedAt)?c.openedAt:null})),nextCursor:page.nextCursor};
 }
 if(!['verify','apply'].includes(body.mode)||body.mode==='apply'&&body.confirmStateOnly!==true)throw Error('STATE_ONLY_CONFIRMATION_REQUIRED');
 const identityFields=['rowId','workspaceId','groupId','legId','tradeAccountId','brokerPositionId'];
 if(!Array.isArray(body.manifest)||!body.manifest.length||body.manifest.length>5||body.manifest.some(item=>!item||identityFields.some(key=>typeof item[key]!=='string'||!item[key].trim()||item[key].length>256)))throw Error('INVALID_MANIFEST_IDS');
 const totals={examined:0,protectedOpen:0,eligible:0,applied:0,unchanged:0,deferred:0,unresolved:0,absent:0};
 const deps=new Map();
 const eligibleManifest=[];
 const reasons={};const count=reason=>{reasons[reason]=(reasons[reason]||0)+1;};
 const diagnostic=body.mode==='verify'&&body.diagnostic===true;
 try{
   // Sequential broker reads bound connection load; normal trading remains
   // independent. Existing account/provider identity checks stay in force.
   for(const item of new Map(body.manifest.map(item=>[item.rowId,item])).values()){
     const rowId=item.rowId;
     totals.examined++;
     let stage='MANIFEST_LOOKUP';
     try{
       const {candidates}=await store.listHistoricalRepairManifestPage({rowId});
       const c=candidates[0];
       if(!c){totals.absent++;continue;}
       if(identityFields.some(key=>c[key]!==item[key])){totals.deferred++;continue;}
       stage='DEPENDENCY_SETUP';
       if(!deps.has(c.workspaceId))deps.set(c.workspaceId,dependenciesFactory({env,persistenceRuntime,workspaceId:c.workspaceId}));
       const reader=deps.get(c.workspaceId);
       stage='ACCOUNT_LOAD';
       const account=await reader.accountLoader(c.workspaceId,c.tradeAccountId);
       if(!account||text(account.id??account.accountId)!==c.tradeAccountId||text(account.workspace_id??account.workspaceId)!==c.workspaceId||account.is_active!==true){totals.deferred++;count('ACCOUNT_UNAVAILABLE_OR_INACTIVE');continue;}
       if(text(account.platform).toLowerCase()!=='mt5'){totals.deferred++;count('PLATFORM_NOT_SUPPORTED');continue;}
       if(!Number.isFinite(c.openedAt)||c.openedAt<=0){totals.unresolved++;count('INVALID_OPENED_AT');continue;}
       if(diagnostic&&typeof reader.readBrokerPositionStatus==='function'){
         try{
           const current=await reader.readBrokerPositionStatus({workspaceId:c.workspaceId,account,brokerPositionId:c.brokerPositionId});
           if(snapshotIdentity(account,c,current)&&current.isOpen===true){totals.protectedOpen++;count('CURRENT_POSITION_CONFIRMED_OPEN');continue;}
           count(snapshotIdentity(account,c,current)&&current.isOpen===false?'CURRENT_POSITION_ABSENT':'CURRENT_STATUS_UNRESOLVED');
         }catch(error){count('CURRENT_STATUS_'+safeFailure(error));}
       }
       stage='CLOSE_HISTORY';
       const snapshot=await reader.readBrokerPositionCloseStatus({workspaceId:c.workspaceId,account,brokerPositionId:c.brokerPositionId,symbol:c.symbol,side:c.side,openedAt:c.openedAt,nowMs:clock()});
       if(!snapshotIdentity(account,c,snapshot)){totals.unresolved++;count('CLOSE_HISTORY_IDENTITY_OR_EVIDENCE_UNRESOLVED');continue;}
       if(snapshot.isOpen===true){totals.protectedOpen++;count('HISTORY_CONFIRMED_OPEN');continue;}
       const activity=classifyBrokerPositionActivity({platform:'mt5',leg:c,snapshot});
       if(snapshot.isOpen!==false||activity.status!=='ACTIVITY_CONFIRMED'||!['STOP_LOSS','MANUAL'].includes(activity.kind)){totals.deferred++;count('FULL_NON_TP_CLOSE_NOT_PROVEN');continue;}
       if(body.mode==='verify'){
         stage='ELIGIBILITY';
         const result=await store.checkOnlineBrokerClosureEligibility(c.workspaceId,c.groupId,c.legId,c.tradeAccountId,c.brokerPositionId,snapshot);
         if(result?.eligible){totals.eligible++;eligibleManifest.push(item);}else{totals.deferred++;count('AUTHORITY_OR_OBLIGATION_GUARD');}
         continue;
       }
       stage='STATE_APPLY';
       const result=await apply(env,c,snapshot,Number(clock()));
       if(result?.outcome==='APPLIED')totals.applied++;
       else if(result?.outcome==='UNCHANGED')totals.unchanged++;
       else totals.deferred++;
     }catch(error){totals.unresolved++;count(stage+'_'+safeFailure(error));}
   }
   return {ok:true,...totals,reasons,...(body.mode==='verify'?{eligibleManifest}: {})};
 }finally{
   await Promise.allSettled([...deps.values()].map(d=>d?.finalizeExecutionBatch?.()));
 }
}
