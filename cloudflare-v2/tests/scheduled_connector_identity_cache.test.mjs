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
