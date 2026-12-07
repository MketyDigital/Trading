import test from 'node:test';
import assert from 'node:assert/strict';
import {createRuntimeControlledTradingEntrypoint} from '../src/v1_runtime_entry.js';
import {allowsPausedTradingRequest,switchAdmissionPaused} from '../src/persistence/trading_switch_admission.js';
const paused={TRADING_STORAGE_SWITCH_PAUSED:'true'};
const req=(path,method='GET')=>new Request('https://example.invalid'+path,{method});
test('planned pause blocks every business HTTP entry before opening a database session',async()=>{
 let called=0,opened=0;
 const base={fetch:async()=>{called++;return new Response('ok')}};
 const runtime=createRuntimeControlledTradingEntrypoint({base,bufferedSwitchIngress:async()=>new Response(JSON.stringify({ok:true,queued:true}),{status:202}),persistenceRuntimeFactory:async()=>{opened++;throw Error('not expected')}});
 for(const [path,method] of [[['/api/v1/admin/connections','GET'],['/api/v1/admin/connections','POST'],['/api/v1/external/mt5/bridge','POST'],['/api/v1/integrations/ctrader/callback','GET'],['/api/webhook/telegram_bot/token','POST'],['/api/v1/mkety-admin/runtime-controls','PATCH'],['/api/v1/access/redeem','POST']]){
  const response=await runtime.fetch(req(path,method),paused);
  assert.equal(response.status,503,path);assert.equal(response.headers.get('Retry-After'),'15');
 }
 for(const path of ['/api/v1/events','/api/v1/external/mtproto/collect','/api/v1/webhooks/telegram-bot/source'])assert.equal((await runtime.fetch(req(path,'POST'),paused)).status,202);
 assert.equal(called,0);assert.equal(opened,0);
 for(const [path,method] of [['/','GET'],['/api/v1/health','GET'],['/api/v1/internal/source-event','POST']]){
  assert.equal((await runtime.fetch(req(path,method),paused)).status,200);
 }
 assert.equal(called,3);assert.equal(opened,0);
 assert.equal(allowsPausedTradingRequest(req('/api/v1/internal/source-event')),false);
});
test('paused queue messages are retried without dispatch or acknowledgement; normal path unchanged',async()=>{
 let dispatched=0,retries=0,acks=0;
 const runtime=createRuntimeControlledTradingEntrypoint({base:{queue:async()=>{dispatched++;return 'normal'}}});
 const batch={messages:[{retry:o=>{assert.equal(o.delaySeconds,60);retries++},ack:()=>acks++}]};
 const result=await runtime.queue(batch,paused);
 assert.equal(result.retried,1);assert.equal(result.acknowledged,0);assert.equal(retries,1);assert.equal(acks,0);assert.equal(dispatched,0);
 assert.equal(await runtime.queue(batch,{TRADING_STORAGE_SWITCH_PAUSED:'false'}),'normal');assert.equal(dispatched,1);
 assert.equal(switchAdmissionPaused({}),false);
});
