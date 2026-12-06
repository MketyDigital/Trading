import test from 'node:test';
import assert from 'node:assert/strict';
import {archiveAcknowledgedBatch} from '../src/persistence/journal_archive_lifecycle.js';
const row={direction:'d1_to_postgres',authorityEpoch:1,sequence:1,idempotencyKey:'k1',entityType:'trading_event',entityId:'e',operation:'upsert',payloadJson:'{"x":1}',createdAt:'2026-12-05'};
function setup(){
 const objects=new Map(),records=new Map(),calls={puts:0,gets:0};
 const bucket={async put(k,b,o){calls.puts++;assert.equal(o.onlyIf.etagDoesNotMatch,'*');if(!objects.has(k))objects.set(k,Buffer.from(b));},async get(k){calls.gets++;const b=objects.get(k);return b?{size:b.length,arrayBuffer:async()=>b}:null;}};
 const manifests={reserve:async()=>true,find:async k=>records.get(k),recordVerified:async m=>{records.set(m.key,m);}};
 return {objects,records,calls,bucket,manifests,rows:[row],epoch:1,checkpoint:1};
}
test('one batch uses one upload and one verification read, completed retries use neither',async()=>{
 const x=setup();const a=await archiveAcknowledgedBatch(x);assert.equal(a.status,'verified');
 assert.equal((await archiveAcknowledgedBatch(x)).status,'already_verified');
 assert.deepEqual(x.calls,{puts:1,gets:1});
});
test('interrupted manifest write recovers without overwriting existing object',async()=>{
 const x=setup(),record=x.manifests.recordVerified;
 x.manifests.recordVerified=async()=>{throw Error('interrupted');};
 await assert.rejects(()=>archiveAcknowledgedBatch(x),/interrupted/);
 const original=[...x.objects.values()][0];
 x.manifests.recordVerified=record;
 await archiveAcknowledgedBatch(x);
 assert.equal([...x.objects.values()][0],original);
 assert.equal(x.records.size,1);
});
test('corruption and unacknowledged sequences never produce verified manifests',async()=>{
 const x=setup(),put=x.bucket.put;
 x.bucket.put=async(...args)=>{await put(...args);[...x.objects.values()][0][0]^=1;};
 await assert.rejects(()=>archiveAcknowledgedBatch(x),/integrity/);
 assert.equal(x.records.size,0);
 const y=setup();y.checkpoint=0;await assert.rejects(()=>archiveAcknowledgedBatch(y));assert.deepEqual(y.calls,{puts:0,gets:0});
});

test('exhausted daily budget prevents R2 requests',async()=>{const x=setup();x.manifests.reserve=async()=>false;await assert.rejects(()=>archiveAcknowledgedBatch(x),/budget exhausted/);assert.deepEqual(x.calls,{puts:0,gets:0});});
