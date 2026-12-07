// Cloudflare Queues PATCH changes delivery pause state without purging or
// modifying producers/consumers. See /api/resources/queues/methods/edit/.
// This module is imported by an administrative switch coordinator; it has no
// top-level mutations and does not claim that pausing drains existing work.
const queueName='mkety-trading-source-events',dlqName='mkety-trading-source-events-dlq',workerName='mkety-copier-engine';
const idOk=id=>typeof id==='string'&&/^[a-f0-9]{32}$/i.test(id);
const fail=message=>{throw Error(message)};
function assertQueue(queue,id){
 if(!idOk(id)||queue?.queue_id!==id||queue.queue_name!==queueName)fail('Trading queue identity mismatch');
 if(!Array.isArray(queue.consumers)||queue.consumers.length!==1||queue.consumers_total_count!==1)fail('Unexpected Trading queue consumers');
 const consumer=queue.consumers[0];
 if(consumer.type!=='worker'||consumer.script_name!==workerName||consumer.dead_letter_queue!==dlqName||!idOk(consumer.consumer_id))fail('Trading queue consumer mismatch');
 if(!Array.isArray(queue.producers)||queue.producers.length!==1||queue.producers_total_count!==1||queue.producers[0].type!=='worker'||queue.producers[0].script!==workerName)fail('Trading queue producer mismatch');
 if(typeof queue.settings?.delivery_paused!=='boolean'||!Number.isSafeInteger(queue.settings.message_retention_period)||queue.settings.message_retention_period<3600)fail('Trading queue retention state unavailable');
 return queue;
}
export async function readTradingQueue(api){
 const matches=await api('/queues?name='+encodeURIComponent(queueName));
 if(!Array.isArray(matches))fail('Trading queue inventory unavailable');
 const exact=matches.filter(x=>x.queue_name===queueName);
 if(exact.length!==1||!idOk(exact[0].queue_id))fail('Trading queue missing or ambiguous');
 const id=exact[0].queue_id;
 const queue=assertQueue(await api('/queues/'+id),id);
 const metrics=await api('/queues/'+id+'/metrics');
 if(!Number.isSafeInteger(metrics?.backlog_count)||metrics.backlog_count<0||!Number.isSafeInteger(metrics.backlog_bytes)||metrics.backlog_bytes<0)fail('Trading queue metrics unavailable');
 return {id,queue,metrics};
}
export async function setTradingQueueDelivery({api,paused,expectedPaused,confirmation}){
 if(typeof paused!=='boolean'||typeof expectedPaused!=='boolean'||paused===expectedPaused||confirmation!==(paused?'PAUSE_TRADING_QUEUE_DELIVERY':'RESUME_TRADING_QUEUE_DELIVERY'))fail('Explicit queue transition confirmation required');
 const before=await readTradingQueue(api);
 if(before.queue.settings.delivery_paused!==expectedPaused)fail('Trading queue state changed; refuse transition');
 // Preserve all known retention/delay settings; only delivery_paused changes.
 const settings={...before.queue.settings,delivery_paused:paused};
 await api('/queues/'+before.id,'PATCH',{settings});
 const after=await readTradingQueue(api);
 if(after.id!==before.id||after.queue.settings.delivery_paused!==paused||after.queue.settings.message_retention_period!==before.queue.settings.message_retention_period||after.queue.settings.delivery_delay!==before.queue.settings.delivery_delay||after.queue.consumers[0].consumer_id!==before.queue.consumers[0].consumer_id)fail('Trading queue transition readback mismatch');
 return {paused,backlogCount:after.metrics.backlog_count,retentionSeconds:after.queue.settings.message_retention_period,inFlightDrained:false};
}
export function tradingQueueSummary(proof){
 return {deliveryPaused:proof.queue.settings.delivery_paused,retentionSeconds:proof.queue.settings.message_retention_period,backlogCount:proof.metrics.backlog_count,backlogBytes:proof.metrics.backlog_bytes,maxRetries:proof.queue.consumers[0].settings?.max_retries,inFlightDrained:false};
}
