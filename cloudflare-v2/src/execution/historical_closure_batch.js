import { createProductionExecutionDependencies } from './production_execution_deps_unified.js';
import { classifyBrokerPositionActivity } from './broker_tp_fill_detection.js';

const text=v=>String(v??'').trim();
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
   return {ok:true,manifest:page.candidates.map(c=>({rowId:c.rowId,workspaceId:c.workspaceId,groupId:c.groupId,legId:c.legId,tradeAccountId:c.tradeAccountId,brokerPositionId:c.brokerPositionId})),nextCursor:page.nextCursor};
 }
 if(!['verify','apply'].includes(body.mode)||body.mode==='apply'&&body.confirmStateOnly!==true)throw Error('STATE_ONLY_CONFIRMATION_REQUIRED');
 const identityFields=['rowId','workspaceId','groupId','legId','tradeAccountId','brokerPositionId'];
 if(!Array.isArray(body.manifest)||!body.manifest.length||body.manifest.length>5||body.manifest.some(item=>!item||identityFields.some(key=>typeof item[key]!=='string'||!item[key].trim()||item[key].length>256)))throw Error('INVALID_MANIFEST_IDS');
 const totals={examined:0,protectedOpen:0,eligible:0,applied:0,unchanged:0,deferred:0,unresolved:0,absent:0};
 const deps=new Map();
 const eligibleManifest=[];
 try{
   // Sequential broker reads bound connection load; normal trading remains
   // independent. Existing account/provider identity checks stay in force.
   for(const item of new Map(body.manifest.map(item=>[item.rowId,item])).values()){
     const rowId=item.rowId;
     totals.examined++;
     try{
       const {candidates}=await store.listHistoricalRepairManifestPage({rowId});
       const c=candidates[0];
       if(!c){totals.absent++;continue;}
       if(identityFields.some(key=>c[key]!==item[key])){totals.deferred++;continue;}
       if(!deps.has(c.workspaceId))deps.set(c.workspaceId,dependenciesFactory({env,persistenceRuntime,workspaceId:c.workspaceId}));
       const reader=deps.get(c.workspaceId);
       const account=await reader.accountLoader(c.workspaceId,c.tradeAccountId);
       if(!account||text(account.id??account.accountId)!==c.tradeAccountId||text(account.workspace_id??account.workspaceId)!==c.workspaceId||account.is_active!==true){totals.deferred++;continue;}
       if(text(account.platform).toLowerCase()!=='mt5'){totals.deferred++;continue;}
       if(!Number.isFinite(c.openedAt)||c.openedAt<=0){totals.unresolved++;continue;}
       const snapshot=await reader.readBrokerPositionCloseStatus({workspaceId:c.workspaceId,account,brokerPositionId:c.brokerPositionId,symbol:c.symbol,side:c.side,openedAt:c.openedAt,nowMs:clock()});
       const envName=text(account.environment).toLowerCase();
       if(!snapshot||!['demo','live'].includes(envName)||text(snapshot.accountId)!==text(account.account_id??account.brokerAccountId)||text(snapshot.serverName)!==text(account.server_name??account.serverName)||text(snapshot.environment).toLowerCase()!==envName||snapshot.isLive!==(envName==='live')||text(snapshot.positionId)!==c.brokerPositionId){totals.unresolved++;continue;}
       if(snapshot.isOpen===true){totals.protectedOpen++;continue;}
       const activity=classifyBrokerPositionActivity({platform:'mt5',leg:c,snapshot});
       if(snapshot.isOpen!==false||activity.status!=='ACTIVITY_CONFIRMED'||!['STOP_LOSS','MANUAL'].includes(activity.kind)){totals.deferred++;continue;}
       if(body.mode==='verify'){
         const result=await store.checkOnlineBrokerClosureEligibility(c.workspaceId,c.groupId,c.legId,c.tradeAccountId,c.brokerPositionId,snapshot);
         if(result?.eligible){totals.eligible++;eligibleManifest.push(item);}else totals.deferred++;
         continue;
       }
       const result=await apply(env,c,snapshot,Number(clock()));
       if(result?.outcome==='APPLIED')totals.applied++;
       else if(result?.outcome==='UNCHANGED')totals.unchanged++;
       else totals.deferred++;
     }catch{totals.unresolved++;}
   }
   return {ok:true,...totals,...(body.mode==='verify'?{eligibleManifest}: {})};
 }finally{
   await Promise.allSettled([...deps.values()].map(d=>d?.finalizeExecutionBatch?.()));
 }
}
