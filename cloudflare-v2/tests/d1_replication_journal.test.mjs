import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { D1ReplicationJournal } from '../src/persistence/d1_replication_journal.js';
import { compactReplicationPayloadJson, decodeReplicationPayloadJson, JOURNAL_CODEC } from '../src/persistence/replication_payload_codec.js';

function makeD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../db/d1-migrations/0001_trading_storage_replication.sql', import.meta.url), 'utf8'));
  const prepare = sql => {
    let values = [];
    return {
      bind(...args) { values = args; return this; },
      first() { return sqlite.prepare(sql).get(...values) || null; },
      all() { return { results: sqlite.prepare(sql).all(...values) }; },
      run() { const result = sqlite.prepare(sql).run(...values); return { meta: { changes: Number(result.changes) } }; },
    };
  };
  return {
    prepare,
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map(statement => statement.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    close() { sqlite.close(); },
  };
}

test('D1 replication append retries are idempotent and do not create sequence holes', async () => {
  const db = makeD1();
  const journal = new D1ReplicationJournal(db, { now: () => '2026-10-16T00:00:00.000Z' });
  const base = { authorityEpoch: 4, direction: 'd1_to_postgres', entityType: 'trade_event', entityId: 'event-1', operation: 'upsert' };
  const first = await journal.append({ ...base, idempotencyKey: 'event:1', payload: { status: 'READY' } });
  const retry = await journal.append({ ...base, idempotencyKey: 'event:1', payload: { status: 'READY' } });
  const second = await journal.append({ ...base, entityId: 'event-2', idempotencyKey: 'event:2', payload: { status: 'MANAGEMENT' } });

  assert.equal(first.sequence, 1);
  assert.equal(first.inserted, true);
  assert.equal(retry.sequence, 1);
  assert.equal(retry.inserted, false);
  await assert.rejects(() => journal.append({ ...base, idempotencyKey: 'event:1', payload: { status: 'CLOSED' } }), /reused with a different mutation/);
  assert.equal(second.sequence, 2);
  assert.deepEqual((await journal.readAfter({ direction: 'd1_to_postgres', authorityEpoch: 4, sequence: 0 })).map(row => row.sequence), [1, 2]);
  db.close();
});

test('D1 replication journal validates direction, epoch, and required mutation identity', async () => {
  const db = makeD1();
  const journal = new D1ReplicationJournal(db);
  await assert.rejects(() => journal.append({}), /authorityEpoch is required/);
  await assert.rejects(() => journal.append({ authorityEpoch: 0, direction: 'd1_to_postgres', idempotencyKey: 'x', entityType: 'x', entityId: 'x', operation: 'upsert', payload: {} }), /epoch/);
  await assert.rejects(() => journal.append({ authorityEpoch: 1, direction: 'unknown', idempotencyKey: 'x', entityType: 'x', entityId: 'x', operation: 'upsert', payload: {} }), /direction/);
  db.close();
});

test('lossless compressed outbox payloads preserve original bytes, duplicate semantics and ordered replay',async()=>{
 const db=makeD1();
 try{
  const journal=new D1ReplicationJournal(db);
  const input={authorityEpoch:4,direction:'d1_to_postgres',idempotencyKey:'large:1',entityType:'trade_state_group',entityId:'group',operation:'upsert',payload:{details:'αβ-'.repeat(3000),positions:Array.from({length:20},(_,i)=>({i,status:'CLOSED',symbol:'EURUSD',details:'repeated snapshot'}))}};
  const first=await journal.append(input);
  const original=first.payloadJson,compact=compactReplicationPayloadJson(original);
  assert.ok(Buffer.byteLength(compact)<Buffer.byteLength(original)*0.8);
  assert.equal(decodeReplicationPayloadJson(compact),original);
  assert.equal(compactReplicationPayloadJson(compact),compact);
  db.prepare('UPDATE trading_replication_journal SET payload_json=? WHERE direction=? AND authority_epoch=? AND sequence=? AND payload_json=?').bind(compact,input.direction,input.authorityEpoch,first.sequence,original).run();
  const same=await journal.append(input);
  assert.equal(same.inserted,false);assert.equal(same.sequence,first.sequence);assert.equal(same.payloadJson,original);
  await assert.rejects(()=>journal.append({...input,payload:{different:true}}),/reused with a different mutation/);
  const second=await journal.append({...input,idempotencyKey:'next',payload:{small:true}});
  const replay=await journal.readAfter({direction:input.direction,authorityEpoch:input.authorityEpoch});
  assert.deepEqual(replay.map(row=>row.sequence),[first.sequence,second.sequence]);assert.deepEqual(replay[0].payload,input.payload);
  assert.equal(replay[0].payloadJson,original);assert.deepEqual(replay[1].payload,{small:true});
  const broken=JSON.parse(compact);broken[2]='0'.repeat(64);
  assert.throws(()=>decodeReplicationPayloadJson(JSON.stringify(broken)),/REPLICATION_PAYLOAD_CODEC_INVALID/);
  assert.throws(()=>decodeReplicationPayloadJson(JSON.stringify([JOURNAL_CODEC,2_000_001,'0'.repeat(64),'AA=='])),/REPLICATION_PAYLOAD_CODEC_INVALID/);
  assert.equal(compactReplicationPayloadJson('{"small":true}'),'{"small":true}');
  await assert.rejects(()=>journal.append({...input,idempotencyKey:'collision',payload:[JOURNAL_CODEC,1,'x','y']}),/Reserved replication payload codec marker/);
 }finally{db.close();}
});

test('bounded compression and rollback preserve every journal identity and checkpoint; CAS refuses concurrent changes', async()=>{
 const sqlite=new DatabaseSync(':memory:');
 try{
  sqlite.exec(readFileSync(new URL('../db/d1-migrations/0001_trading_storage_replication.sql',import.meta.url),'utf8'));
  sqlite.exec("UPDATE trading_storage_control SET writes_fenced=0 WHERE singleton_id=1");
  const put=sqlite.prepare("INSERT INTO trading_replication_journal(direction,authority_epoch,sequence,idempotency_key,entity_type,entity_id,operation,payload_json,created_at) VALUES ('d1_to_postgres',1,?,?,?,?,?,?,?)");
  const original=JSON.stringify({details:'αβ trade observation '.repeat(800),state:'CLOSED'});
  const compact=compactReplicationPayloadJson(original);
  assert.notEqual(compact,original);
  put.run(1,'key-1','trading_event','event-1','upsert',original,'2026-12-04');
  put.run(2,'key-2','trading_event','event-2','upsert','{"small":true}','2026-12-04');
  sqlite.exec("INSERT INTO trading_replication_counters VALUES ('d1_to_postgres',1,2); INSERT INTO trading_replication_checkpoints VALUES ('trading-passive-replica-v1','d1_to_postgres',1,0,'2026-12-04')");
  const snapshot=()=>({
   journal:sqlite.prepare('SELECT * FROM trading_replication_journal ORDER BY sequence').all().map(row=>({...row})),
   counter:sqlite.prepare('SELECT * FROM trading_replication_counters').all(),
   checkpoint:sqlite.prepare('SELECT * FROM trading_replication_checkpoints').all(),
   control:sqlite.prepare('SELECT * FROM trading_storage_control').all(),
   runtime:sqlite.prepare('SELECT * FROM trading_runtime_controls ORDER BY control_key').all()
  });
  const before=snapshot();
  const cas=sqlite.prepare("UPDATE trading_replication_journal SET payload_json=? WHERE direction='d1_to_postgres' AND authority_epoch=1 AND sequence=? AND payload_json=? AND EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=1 AND writes_fenced=0)");
  assert.equal(Number(cas.run(compact,1,original).changes),1);
  assert.equal(Number(cas.run(compact,1,original).changes),0);
  const after=snapshot();
  assert.equal(decodeReplicationPayloadJson(after.journal[0].payload_json),original);
  assert.deepEqual({...after,journal:after.journal.map(row=>({...row,payload_json:decodeReplicationPayloadJson(row.payload_json)}))},before);
  // Refuse a stale compare-and-swap or a change during fencing.
  assert.equal(Number(cas.run(original,1,'{"different":true}').changes),0);
  sqlite.exec("UPDATE trading_storage_control SET writes_fenced=1 WHERE singleton_id=1");
  assert.equal(Number(cas.run(original,1,compact).changes),0);
  sqlite.exec("UPDATE trading_storage_control SET writes_fenced=0 WHERE singleton_id=1");
  assert.equal(Number(cas.run(decodeReplicationPayloadJson(compact),1,compact).changes),1);
  assert.deepEqual(snapshot(),before);
 }finally{sqlite.close();}
});

 test('digest receipts preserve idempotency without replaying discarded payloads',async()=>{const {makeJournalReceipt}=await import('../src/persistence/journal_receipt.js');const db=makeD1();try{const j=new D1ReplicationJournal(db);const input={authorityEpoch:1,direction:'d1_to_postgres',idempotencyKey:'receipt-1',entityType:'trading_recovery_cursor',entityId:'c',operation:'upsert',payload:{cursor_key:'c',data:'x'.repeat(2000)}};const first=await j.append(input);const receipt=makeJournalReceipt(first.payloadJson);assert.ok(receipt.length<120);db.prepare('UPDATE trading_replication_journal SET payload_json=? WHERE sequence=?').bind(receipt,first.sequence).run();const retry=await j.append(input);assert.equal(retry.inserted,false);assert.equal(retry.sequence,first.sequence);assert.deepEqual(retry.payload,input.payload);await assert.rejects(()=>j.append({...input,payload:{different:true}}),/different mutation/);await assert.rejects(()=>j.readAfter({direction:input.direction,authorityEpoch:1}),/RESTORE_REQUIRED/);const next=await j.append({...input,idempotencyKey:'next'});assert.equal(next.sequence,2);assert.equal((await j.readAfter({direction:input.direction,authorityEpoch:1,sequence:1})).length,1);}finally{db.close();}});
