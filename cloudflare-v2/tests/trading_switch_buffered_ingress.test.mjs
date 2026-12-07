import test from 'node:test';
import assert from 'node:assert/strict';
import {handleBufferedSwitchIngress,createSwitchIngressReader} from '../src/persistence/trading_switch_buffered_ingress.js';
import {createSourceEventQueue} from '../src/sources/source_event_queue.js';
import {signSourcePayload} from '../src/security/source_auth.js';
import {encryptSecret} from '../src/security/secret_box.js';
const now=()=>1770000000000;
const source={id:'source-test',workspace_id:'workspace-test',source_type:'telegram_mtproto',source_instance_id:'instance-test',source_family:'telegram',provider_type:'external_mtproto',external_identity:'scope-test',config:{chat_acceptance_mode:'allowlist',allowed_chat_ids:['123']},secret:'test-source-secret'};
const input={version:'1.0',external_event_id:'telegram:123:2',text:'BUY EURUSD',thread:{reply_to_event_id:'telegram:123:1',edited_event_id:'telegram:123:2'},metadata:{native_identity:{chat_id:'123',message_id:'2'},account_scope:'scope-test'},occurred_at:'2026-02-02T02:40:00Z'};
async function fixture(){
 const queued=[];
 const bot={id:'bot-source',source_family:'telegram',provider_type:'telegram_bot_api',config:{chat_ids:['123']},secret_ciphertext:await encryptSecret('bot-test-secret','master-test')};
 const reader={assertReadable:async()=>{},getActiveSource:async id=>id===source.id?source:null,getActiveTelegramBotSourceByPublicHandle:async h=>h==='test-bot'?bot:null,resolveCollector:async token=>token==='collector-test'?{id:'collector-test',metadata:{}}:null,resolveSourcesForChat:async chat=>chat==='123'?[source]:[],close:async()=>{}};
 const env={TRADING_STORAGE_SWITCH_PAUSED:'true',TRADING_MASTER_KEY:'master-test',SOURCE_EVENT_QUEUE:{send:async x=>queued.push(x)}};
 return {queued,env,run:req=>handleBufferedSwitchIngress(req,env,{readerFactory:async()=>reader,now})};
}
async function signed(inputValue=input,secret=source.secret,ts=now()){
 const raw=JSON.stringify(inputValue);
 return new Request('https://example.invalid/api/v1/events',{method:'POST',body:raw,headers:{'X-Mkety-Source-Id':source.id,'X-Mkety-Timestamp':String(ts),'X-Mkety-Signature':await signSourcePayload(raw,String(ts),secret)}});
}
test('paused signed source preserves raw lineage, rejects invalid auth or chat, and revalidates credential on consume',async()=>{
 const {run,queued}=await fixture();
 assert.equal((await run(await signed(input,'wrong'))).status,401);
 assert.equal((await run(await signed(input,source.secret,now()-31000))).status,401);
 assert.equal((await run(await signed({...input,metadata:{native_identity:{chat_id:'999',message_id:'2'}}}))).status,403);
 assert.equal(queued.length,0);
 assert.equal((await run(await signed())).status,202);
 assert.equal(queued.length,1);assert.deepEqual(JSON.parse(queued[0].rawBody),input);
 assert.ok(!JSON.stringify(queued[0]).includes(source.secret));
 let dispatches=0;
 const make=secret=>createSourceEventQueue({sourceStore:{getActiveSource:async()=>({...source,secret})},dispatch:async e=>{dispatches++;assert.equal(e.rawBody,JSON.stringify(input));assert.equal(e.timestamp,String(now()+100000));return{ok:true}}});
 await assert.rejects(()=>make('rotated').consumeSourceEvent(queued[0],{nowMs:now()+100000}),/authentication changed/);
 await assert.rejects(()=>make(source.secret).consumeSourceEvent({...queued[0],rawBody:'{}'},{nowMs:now()+100000}),/authentication changed/);
 await make(source.secret).consumeSourceEvent(queued[0],{nowMs:now()+100000});
 assert.equal(dispatches,1);
});
test('paused external token and collector routes preserve authorization; Telegram bot stays queue-only',async()=>{
 const {run,queued}=await fixture();
 const post=(path,body,headers={})=>new Request('https://example.invalid'+path,{method:'POST',body:JSON.stringify(body),headers});
 assert.equal((await run(post('/api/v1/external/mtproto/'+source.id,input))).status,401);
 assert.equal((await run(post('/api/v1/external/mtproto/'+source.id,input,{Authorization:'Bearer wrong'}))).status,401);
 assert.equal((await run(post('/api/v1/external/mtproto/'+source.id,input,{Authorization:'Bearer '+source.secret}))).status,202);
 assert.equal((await run(post('/api/v1/external/mtproto/collect',input,{Authorization:'Bearer wrong'}))).status,401);
 assert.equal((await run(post('/api/v1/external/mtproto/collect',input,{Authorization:'Bearer collector-test'}))).status,202);
 const update={update_id:1,message:{message_id:2,date:1770000000,chat:{id:123},text:'BUY EURUSD'}};
 assert.equal((await run(post('/api/v1/webhooks/telegram-bot/test-bot',update,{'X-Telegram-Bot-Api-Secret-Token':'wrong'}))).status,401);
 assert.equal((await run(post('/api/v1/webhooks/telegram-bot/test-bot',update,{'X-Telegram-Bot-Api-Secret-Token':'bot-test-secret'}))).status,200);
 assert.equal(queued.length,3);assert.equal(queued[2].sourceId,'bot-source');
 assert.ok(!JSON.stringify(queued).includes('bot-test-secret'));
});
test('paused reader permits the current source or single fenced prior epoch, never stale authority or disabled access',async()=>{
 let control={active_authority:'d1',authority_epoch:1,writes_fenced:0},enabled=1;
 const DB={prepare(sql){return{async all(){assert.match(sql,/^SELECT/);return{success:true,results:[sql.includes('trading_storage_control')?control:{enabled}]};}}}};
 const env={DB,TRADING_STORAGE_SWITCH_PAUSED:'true',TRADING_STORAGE_AUTHORITY:'d1',TRADING_STORAGE_AUTHORITY_EPOCH:'1',TRADING_MASTER_KEY:'test'};
 await createSwitchIngressReader(env);
 control={active_authority:'postgres',authority_epoch:2,writes_fenced:1};await createSwitchIngressReader(env);
 control.writes_fenced=0;await assert.rejects(()=>createSwitchIngressReader(env),/Stale/);
 control={active_authority:'d1',authority_epoch:3,writes_fenced:0};await assert.rejects(()=>createSwitchIngressReader(env),/Stale/);
 control={active_authority:'d1',authority_epoch:1,writes_fenced:0};enabled=0;await assert.rejects(()=>createSwitchIngressReader(env),/disabled/);
 await assert.rejects(()=>createSwitchIngressReader({...env,TRADING_STORAGE_SWITCH_PAUSED:'false'}),/unavailable/);
});
