import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {captureTradingRebaseline,rebaselineReadPlan} from '../src/persistence/trading_rebaseline_snapshot.js';
function fixture(){
 const db=new DatabaseSync(':memory:');
 for(const migration of ['0001_trading_storage_replication.sql','0002_trading_domain_schema.sql','0004_account_followers.sql'])db.exec(readFileSync(new URL('../db/d1-migrations/'+migration,import.meta.url),'utf8'));
 db.exec("UPDATE trading_storage_control SET writes_fenced=0 WHERE singleton_id=1; INSERT INTO trading_replication_counters VALUES('d1_to_postgres',1,3610796); INSERT INTO trading_replication_checkpoints VALUES('trading-passive-replica-v1','d1_to_postgres',1,166600,CURRENT_TIMESTAMP); INSERT INTO trading_workspace_access(id) VALUES('workspace');");
 let calls=0;
 return {db,get calls(){return calls},async readAtomicBatch(sqls){calls++;db.exec('BEGIN');try{const result=sqls.map(sql=>({success:true,results:db.prepare(sql).all(),meta:{rows_written:0,changed_db:false}}));db.exec('COMMIT');return result}catch(e){db.exec('ROLLBACK');throw e}}};
}
const integrityKey='fixture-only-key-not-a-real-secret-1234567890';
test('capture all 29 current tables and watermark in one batch, without querying old payloads',async()=>{const s=fixture();try{const args={readAtomicBatch:s.readAtomicBatch.bind(s),integrityKey};const x=await captureTradingRebaseline(args);assert.equal(s.calls,1);assert.equal(x.tableManifest.length,29);assert.equal(x.sourceSequence,3610796);assert.equal(x.appliedSequence,166600);assert.equal(x.rowsByTable.trading_workspace_access[0].id,'workspace');assert.equal(x.rowsByTable.trading_replication_journal,undefined);assert.equal(x.cleanupAuthorized,false);assert.equal(x.parityVerified,false);assert.equal(x.integrity,(await captureTradingRebaseline(args)).integrity);assert.equal(rebaselineReadPlan().some(x=>x.sql.includes('FROM trading_replication_journal')),false);}finally{s.db.close()}});
test('refuse oversized, fenced, partial or mutating snapshots',async()=>{const s=fixture();try{const args={readAtomicBatch:s.readAtomicBatch.bind(s),integrityKey};await assert.rejects(()=>captureTradingRebaseline({...args,maxRows:1}),/row budget/);await assert.rejects(()=>captureTradingRebaseline({...args,maxBytes:1}),/byte budget/);await assert.rejects(()=>captureTradingRebaseline({...args,readAtomicBatch:async sql=>(await s.readAtomicBatch(sql)).slice(1)}),/atomic read-only/i);await assert.rejects(()=>captureTradingRebaseline({...args,readAtomicBatch:async sql=>{const result=await s.readAtomicBatch(sql);result[0].meta.rows_written=1;return result}}),/atomic read-only/i);s.db.exec('UPDATE trading_storage_control SET writes_fenced=1');await assert.rejects(()=>captureTradingRebaseline(args),/authority/);}finally{s.db.close()}});
