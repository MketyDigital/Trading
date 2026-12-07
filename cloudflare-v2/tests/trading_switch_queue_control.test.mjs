import test from 'node:test';
import assert from 'node:assert/strict';
import {readTradingQueue,setTradingQueueDelivery,tradingQueueSummary} from '../../.github/scripts/trading_switch_queue_control.mjs';
const id='a'.repeat(32),cid='b'.repeat(32);
function fixture(){
 const queue={queue_id:id,queue_name:'mkety-trading-source-events',consumers_total_count:1,producers_total_count:1,consumers:[{type:'worker',script_name:'mkety-copier-engine',consumer_id:cid,dead_letter_queue:'mkety-trading-source-events-dlq',settings:{max_retries:8}}],producers:[{type:'worker',script:'mkety-copier-engine'}],settings:{delivery_paused:false,message_retention_period:86400,delivery_delay:0}};
 let writes=0;
 const api=async(path,method='GET',body)=>{if(method==='PATCH'){assert.equal(path,'/queues/'+id);writes++;queue.settings=structuredClone(body.settings);return structuredClone(queue);}assert.equal(method,'GET');if(path.startsWith('/queues?'))return[{queue_name:queue.queue_name,queue_id:id}];if(path.endsWith('/metrics'))return{backlog_count:2,backlog_bytes:600};return structuredClone(queue);};
 return{queue,api,writes:()=>writes};
}
test('queue proof and explicit pause/resume retain producer, consumer and retention',async()=>{
 const f=fixture();
 assert.equal(tradingQueueSummary(await readTradingQueue(f.api)).deliveryPaused,false);
 assert.equal(f.writes(),0);
 const result=await setTradingQueueDelivery({api:f.api,paused:true,expectedPaused:false,confirmation:'PAUSE_TRADING_QUEUE_DELIVERY'});
 assert.equal(result.paused,true);assert.equal(result.inFlightDrained,false);assert.equal(result.retentionSeconds,86400);
 await assert.rejects(()=>setTradingQueueDelivery({api:f.api,paused:true,expectedPaused:false,confirmation:'PAUSE_TRADING_QUEUE_DELIVERY'}),/state changed/);
 await setTradingQueueDelivery({api:f.api,paused:false,expectedPaused:true,confirmation:'RESUME_TRADING_QUEUE_DELIVERY'});
 assert.equal(f.writes(),2);
});
test('no mutation on wrong consumer or missing explicit confirmation',async()=>{
 const f=fixture();
 await assert.rejects(()=>setTradingQueueDelivery({api:f.api,paused:true,expectedPaused:false}),/confirmation/);
 f.queue.consumers[0].script_name='other-worker';
 await assert.rejects(()=>setTradingQueueDelivery({api:f.api,paused:true,expectedPaused:false,confirmation:'PAUSE_TRADING_QUEUE_DELIVERY'}),/consumer mismatch/);
 assert.equal(f.writes(),0);
});
