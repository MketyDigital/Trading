import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {createArchiveMetadata} from '../src/persistence/journal_archive_metadata.js';
function setup(){
 const sqlite=new DatabaseSync(':memory:');
 for(const file of ['0001_trading_storage_replication.sql','0008_trading_archive_metadata.sql'])sqlite.exec(readFileSync(new URL('../db/d1-migrations/'+file,import.meta.url),'utf8'));
 const db={prepare(sql){return {bind(...args){return {first:()=>sqlite.prepare(sql).get(...args),run:()=>({meta:{changes:Number(sqlite.prepare(sql).run(...args).changes)}})}}}}};
 return {sqlite,db};
}
test('daily archive attempts are capped and reset on UTC day boundary',async()=>{
 const {sqlite,db}=setup();try{
 let date=new Date('2026-12-05T23:59:00Z');const metadata=createArchiveMetadata(db,{now:()=>date});
 for(let i=0;i<50;i++)assert.equal(await metadata.reserve(),true);
 assert.equal(await metadata.reserve(),false);
 date=new Date('2026-12-06T00:00:00Z');assert.equal(await metadata.reserve(),true);
 }finally{sqlite.close();}
});
test('manifest recording requires live D1 authority and acknowledged sequence',async()=>{
 const {sqlite,db}=setup();try{
 const metadata=createArchiveMetadata(db);const m={key:'test',epoch:1,first:1,last:2,verified:true};
 await assert.rejects(()=>metadata.recordVerified(m),/fence/);
 sqlite.exec("UPDATE trading_storage_control SET writes_fenced=0; INSERT INTO trading_replication_checkpoints VALUES ('trading-passive-replica-v1','d1_to_postgres',1,1,'2026-12-05')");
 await assert.rejects(()=>metadata.recordVerified(m),/fence/);
 sqlite.exec("UPDATE trading_replication_checkpoints SET last_sequence=2");
 await metadata.recordVerified(m);await metadata.recordVerified(m);assert.deepEqual(await metadata.find(m.key),m);
 await assert.rejects(()=>metadata.recordVerified({...m,last:3}),/fence/);
 }finally{sqlite.close();}
});
