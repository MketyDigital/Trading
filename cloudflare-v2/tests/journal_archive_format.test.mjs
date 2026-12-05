import test from 'node:test';
import assert from 'node:assert/strict';
import {encodeJournalArchive,verifyJournalArchive} from '../src/persistence/journal_archive_format.js';
const row=sequence=>({direction:'d1_to_postgres',authorityEpoch:1,sequence,idempotencyKey:'k'+sequence,entityType:'trading_event',entityId:'e',operation:'upsert',payloadJson:'{"text":"αβ"}',createdAt:'2026-12-05'});
test('archive preserves original bytes and identities',()=>{
 const rows=[row(3),row(4)];
 const a=encodeJournalArchive(rows,{epoch:1,checkpoint:4});
 assert.deepEqual(verifyJournalArchive(a.bytes,a.manifest),rows);
 assert.match(a.key,/epoch-1\/3-4-/);
 const corrupt=Buffer.from(a.bytes);corrupt[0]^=1;
 assert.throws(()=>verifyJournalArchive(corrupt,a.manifest),/integrity/);
 assert.throws(()=>verifyJournalArchive(a.bytes,{...a.manifest,count:3}),/manifest/);
});
test('archive refuses gaps, wrong authority and unacknowledged rows',()=>{
 assert.throws(()=>encodeJournalArchive([row(3),row(5)],{epoch:1,checkpoint:5}),/contiguous/);
 assert.throws(()=>encodeJournalArchive([row(3)],{epoch:1,checkpoint:2}),/acknowledged/);
 assert.throws(()=>encodeJournalArchive([row(3)],{epoch:2,checkpoint:3}),/contiguous/);
});
