import test from 'node:test';
import assert from 'node:assert/strict';
import {PostgresTradingDatabase} from '../src/persistence/postgres_database.js';
import {appendPostgresReplicationEventInTransaction} from '../src/persistence/postgres_replication_journal.js';
test('compact PostgreSQL transactions do not append history; mismatch rolls back',async()=>{
 const calls=[];
 const client={async connect(){},async end(){},async query(sql){calls.push(sql);return {rows:[]}}};
 const db=new PostgresTradingDatabase(client,{compactAuthorityEpoch:2});
 const input={authorityEpoch:2,direction:'postgres_to_d1',idempotencyKey:'test',entityType:'trade_state_group',entityId:'id',operation:'upsert',payload:{test:true}};
 assert.equal((await db.transaction(q=>appendPostgresReplicationEventInTransaction(q,input))).compact,true);
 assert.deepEqual(calls,['BEGIN','COMMIT']);
 await assert.rejects(db.transaction(q=>appendPostgresReplicationEventInTransaction(q,{...input,authorityEpoch:3})),/epoch mismatch/);
 assert.deepEqual(calls,['BEGIN','COMMIT','BEGIN','ROLLBACK']);
 await db.close();
});
