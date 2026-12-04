import test from 'node:test';
import assert from 'node:assert/strict';
import { runHistoricalClosureBatch } from '../src/execution/historical_closure_batch.js';
import { handleMketyAdminTradeRepairRequest } from '../src/http/v1_mkety_admin_trade_repair.js';
const env={BROKER_ACTIVITY_HISTORICAL_REPAIR_ENABLED:'true'};
const row={rowId:'row',workspaceId:'ws',groupId:'g',legId:'l',tradeAccountId:'a',brokerPositionId:'123',symbol:'EURUSD',side:'BUY',openedAt:1000};
const item=Object.fromEntries(['rowId','workspaceId','groupId','legId','tradeAccountId','brokerPositionId'].map(key=>[key,row[key]]));
const account={id:'a',workspace_id:'ws',account_id:'broker',server_name:'Demo',environment:'demo',platform:'mt5',is_active:true};
const proof={accountId:'broker',serverName:'Demo',environment:'demo',isLive:false,positionId:'123',isOpen:false,initialLots:0.1,closedLots:0.1,deals:[{dealId:'exit',positionId:'123',lots:0.1,entry:'OUT',reason:'SL'}]};
function harness(snapshot=proof,eligible=true){
 let applies=0,checks=0,reads=0;
 const store={async listHistoricalRepairManifestPage({rowId}){return{candidates:rowId==='missing'?[]:[row],nextCursor:'row'};},async checkOnlineBrokerClosureEligibility(){checks++;return{eligible};}};
 const options={env,persistenceRuntime:{tradeState:store},dependenciesFactory:()=>({accountLoader:async()=>account,readBrokerPositionCloseStatus:async()=>{reads++;return snapshot;},dispatchAction:()=>{throw Error('must not execute');}}),apply:async()=>{applies++;return{outcome:'APPLIED'};}};
 return {run:body=>runHistoricalClosureBatch({...options,body}),counts:()=>({applies,checks,reads})};
}
test('manifest is read only; verify requires proof; apply never dispatches',async()=>{
 const h=harness();
 assert.deepEqual(await h.run({mode:'discover'}),{ok:true,manifest:[{...item,openedAt:1000}],nextCursor:'row'});assert.equal(h.counts().reads,0);
 assert.equal((await h.run({mode:'verify',manifest:[item]})).eligible,1);assert.equal(h.counts().applies,0);
 await assert.rejects(h.run({mode:'apply',manifest:[item]}),/STATE_ONLY_CONFIRMATION_REQUIRED/);
 assert.equal((await h.run({mode:'apply',confirmStateOnly:true,manifest:[item,item,{...item,rowId:'missing'}]})).applied,1);
 assert.equal(h.counts().applies,1);
 assert.equal((await h.run({mode:'apply',confirmStateOnly:true,manifest:[{...item,brokerPositionId:'changed'}]})).deferred,1);
 assert.equal(h.counts().applies,1);
});
test('open, uncertain, partial, TP and mismatched broker snapshots cannot be applied',async()=>{
 for(const snapshot of [{...proof,isOpen:true},{...proof,accountId:'other'},{...proof,serverName:'other'},{...proof,closedLots:0.05},{...proof,deals:[{...proof.deals[0],reason:'TP'}]},null]){
   const h=harness(snapshot);
   assert.equal((await h.run({mode:'apply',confirmStateOnly:true,manifest:[item]})).applied,0);
   assert.equal(h.counts().applies,0);
 }
});
test('owner endpoint requires authentication and explicit state-only confirmation; existing repair is not invoked',async()=>{
 const request=(secret,body)=>new Request('https://example.test/api/v1/mkety-admin/trade-repair/historical-closures',{method:'POST',headers:{'X-Mkety-Admin-Secret':secret,'content-type':'application/json'},body:JSON.stringify(body)});
 const options={persistenceRuntime:{},repairFn:()=>{throw Error('legacy trade repair must not run');},historicalFn:async()=>({ok:true,applied:1})};
 const e={...env,MKETY_TRADING_ADMIN_SECRET:'test'};
 assert.equal((await handleMketyAdminTradeRepairRequest(request('wrong',{mode:'apply',confirmStateOnly:true}),e,options)).status,401);
 assert.equal((await handleMketyAdminTradeRepairRequest(request('test',{mode:'apply'}),e,options)).status,400);
 assert.equal((await handleMketyAdminTradeRepairRequest(request('test',{mode:'apply',confirmStateOnly:true}),{MKETY_TRADING_ADMIN_SECRET:'test'},options)).status,403);
 assert.equal((await handleMketyAdminTradeRepairRequest(request('test',{mode:'apply',confirmStateOnly:true}),e,options)).status,200);
});

test('diagnostic verifies current open position without close history or repair',async()=>{
 const store={async listHistoricalRepairManifestPage(){return{candidates:[row]};}};
 let history=0;
 const result=await runHistoricalClosureBatch({env,persistenceRuntime:{tradeState:store},body:{mode:'verify',diagnostic:true,manifest:[item]},
 dependenciesFactory:()=>({accountLoader:async()=>account,readBrokerPositionStatus:async()=>({...proof,isOpen:true}),
 readBrokerPositionCloseStatus:async()=>{history++;throw Error('must not read closed history');}}),apply:()=>{throw Error('must not apply');}});
 assert.equal(result.protectedOpen,1);assert.equal(history,0);
 assert.deepEqual(result.reasons,{CURRENT_POSITION_CONFIRMED_OPEN:1});
});
test('diagnostic failure labels never reveal provider text or mark absent positions closed',async()=>{
 const store={async listHistoricalRepairManifestPage(){return{candidates:[row]};}};
 const result=await runHistoricalClosureBatch({env,persistenceRuntime:{tradeState:store},body:{mode:'verify',diagnostic:true,manifest:[item]},
 dependenciesFactory:()=>({accountLoader:async()=>account,readBrokerPositionStatus:async()=>({...proof,isOpen:false}),
 readBrokerPositionCloseStatus:async()=>{throw Error('MT5 connector position close history request failed: 404 secret-url');}}),apply:()=>{throw Error('must not apply');}});
 assert.equal(result.unresolved,1);assert.equal(result.eligible,0);
 assert.deepEqual(result.reasons,{CURRENT_POSITION_ABSENT:1,CLOSE_HISTORY_BROKER_HTTP_404:1});
 assert.equal(JSON.stringify(result).includes('secret-url'),false);
});
