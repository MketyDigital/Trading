import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {validateIndexPair,redundant,planSql} from './trading_d1_redundant_index.mjs';
test('drop only identical nonunique index; keep rows, uniqueness, ordered range and idempotency key',async()=>{
 const db=new DatabaseSync(':memory:');
 try{
 db.exec(readFileSync('cloudflare-v2/db/d1-migrations/0001_trading_storage_replication.sql','utf8'));
 const add=db.prepare("INSERT INTO trading_replication_journal VALUES('d1_to_postgres',1,?,?,'x','id','upsert','{}','2026-12-04')");
 for(let i=1;i<=1000;i++)add.run(i,'k'+i);
 const list=()=>db.prepare('PRAGMA index_list("trading_replication_journal")').all();
 const info=name=>db.prepare('PRAGMA index_xinfo("'+name+'")').all();
 const first=await validateIndexPair(list(),info);assert.equal(first.extra,true);
 db.exec('DROP INDEX '+redundant);
 const post=await validateIndexPair(list(),info);assert.equal(post.extra,false);assert.equal(post.primary,first.primary);
 assert.ok(db.prepare(planSql).all().some(x=>x.detail.includes(post.primary)));
 assert.equal(db.prepare('SELECT COUNT(*) n FROM trading_replication_journal').get().n,1000);
 assert.throws(()=>add.run(1,'new'));assert.throws(()=>add.run(1001,'k1'));
 db.exec('CREATE INDEX '+redundant+' ON trading_replication_journal(direction,authority_epoch,sequence DESC)');
 await assert.rejects(()=>validateIndexPair(list(),info),/differ/);
 }finally{db.close();}
});
