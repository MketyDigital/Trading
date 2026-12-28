import test from 'node:test';
import assert from 'node:assert/strict';
import { createScheduledConnectorIdentityCache } from '../src/execution/scheduled_connector_identity_cache.js';

const account={id:'a',workspace_id:'w',account_id:'123',server_name:'Demo',environment:'demo',credential_ciphertext:'test-ciphertext'};
test('one fresh scheduled identity lookup is shared by independent read-only requests within its short lifetime',async()=>{
 let now=100,loads=0;
 const cache=createScheduledConnectorIdentityCache({clock:()=>now,load:async()=>({sequence:++loads})});
 const [a,b]=await Promise.all([cache(account),cache({...account})]);
 assert.equal(a,b);assert.equal(loads,1);
 now=5099;assert.equal(await cache(account),a);
 now=5100;assert.equal((await cache(account)).sequence,2);
});
test('tenant, account, server, environment and credential changes never reuse an identity',async()=>{
 let loads=0;
 const cache=createScheduledConnectorIdentityCache({clock:()=>100,load:async()=>({sequence:++loads})});
 await cache(account);
 for(const patch of [{workspace_id:'x'},{id:'b'},{account_id:'456'},{server_name:'Live'},{environment:'live'},{credential_ciphertext:'new-ciphertext'}])await cache({...account,...patch});
 assert.equal(loads,7);
});
test('failed identity lookups are shared only while in flight and never cached after rejection',async()=>{
 let loads=0;
 const cache=createScheduledConnectorIdentityCache({clock:()=>100,load:async()=>{if(++loads===1)throw Error('offline');return {online:true};}});
 const results=await Promise.allSettled([cache(account),cache(account)]);
 assert.deepEqual(results.map(x=>x.status),['rejected','rejected']);assert.equal(loads,1);
 assert.deepEqual(await cache(account),{online:true});assert.equal(loads,2);
});
test('cache instances cannot leak identity evidence across invocations',async()=>{
 let loads=0;const load=async()=>++loads;
 const a=createScheduledConnectorIdentityCache({clock:()=>100,load}),b=createScheduledConnectorIdentityCache({clock:()=>100,load});
 assert.equal(await a(account),1);assert.equal(await b(account),2);
});


test('real MT5 read adapters reuse the scheduled probe but check every returned snapshot, and ordinary preflight stays fresh',async()=>{
 const {createProductionExecutionDependencies}=await import('../src/execution/production_execution_deps_unified.js');
 const bound={...account,platform:'mt5',provider_mode:'mt5_connector',provider_config:{status:'connected'}};
 let probes=0,reads=0,decryptions=0,mismatch=false;
 const deps=createProductionExecutionDependencies({workspaceId:'w',env:{TRADING_MASTER_KEY:'test-only'},supabase:{from(){assert.fail('unexpected persistence read');}},scheduledObservations:true},{
  decryptCredentialsFn:async()=>{decryptions++;return {gatewayUrl:'https://connector.example.test',controlSecret:'test-only'};},
  fetchFn:async(url,options)=>{
   if(options.method==='GET'){
    probes++;return Response.json({ok:true,online:true,accountRowId:'a',identity:{accountNumber:'123',serverName:'Demo',isLive:false}});
   }
   reads++;const body=JSON.parse(options.body);
   return Response.json({ok:true,accountRowId:'a',snapshot:{status:'PENDING',accountId:mismatch?'wrong':'123',serverName:'Demo',environment:'demo',isLive:false,...(body.positionId?{positionId:body.positionId}:{brokerOrderId:body.brokerOrderId})}});
  },
 });
 const common={workspaceId:'w',account:bound,scheduledObservation:true};
 assert.equal((await deps.readPendingOrderLifecycleStatus({...common,brokerOrderId:'100'})).brokerOrderId,'100');
 assert.equal((await deps.readBrokerPositionCloseStatus({...common,brokerPositionId:'200'})).positionId,'200');
 assert.equal((await deps.readBrokerPositionStatus({...common,brokerPositionId:'200'})).positionId,'200');
 assert.equal(probes,1);assert.equal(decryptions,1);assert.equal(reads,3);
 mismatch=true;
 assert.equal((await deps.readBrokerPositionStatus({...common,brokerPositionId:'200'})).status,'UNRESOLVED');
 mismatch=false;
 await deps.readBrokerPositionCloseStatus({...common,scheduledObservation:false,brokerPositionId:'200'});
 assert.equal(probes,2);assert.equal(decryptions,2);assert.equal(reads,5);
});
