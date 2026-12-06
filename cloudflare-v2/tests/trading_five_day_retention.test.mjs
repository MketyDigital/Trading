import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {RETENTION_STEPS,historyMutationSql,historyCandidateSql} from '../src/persistence/trading_five_day_retention.js';
import {RETIRED_HISTORY_CONSUMER} from '../src/persistence/d1_history_retirement.js';
const old='2026-11-20T00:00:00Z',recent='2026-12-05T00:00:00Z',cutoff='2026-12-01T00:00:00Z';
function fixture(){
 const db=new DatabaseSync(':memory:');
 for(const migration of ['0001_trading_storage_replication.sql','0002_trading_domain_schema.sql','0004_account_followers.sql'])db.exec(readFileSync(new URL('../db/d1-migrations/'+migration,import.meta.url),'utf8'));
 db.exec("PRAGMA foreign_keys=ON; UPDATE trading_storage_control SET writes_fenced=0 WHERE singleton_id=1; INSERT INTO trading_workspace_access(id,display_name) VALUES('ws','Keep portal'); INSERT INTO source_connections(id,workspace_id,source_type,source_instance_id,secret_ciphertext,source_family,provider_type) VALUES('src','ws','telegram','src','protected','telegram','external_mtproto');");
 const event=db.prepare("INSERT INTO trading_events(id,workspace_id,source_connection_id,external_event_id,source_type,received_at,created_at,occurred_at,raw_text,structured_payload,processing_status) VALUES(?,'ws','src',?,'telegram',?,?,?,'BUY XAUUSD','{\"signal\":1}','READY')");
 for(const [id,date] of [['old',old],['active',old],['recent',recent],['pending',old],['oldRecentRevision',old],['oldUnresolved',old]])event.run(id,id,date,date,date);
 const group=db.prepare("INSERT INTO position_groups(id,workspace_id,source_event_id,canonical_symbol,side,order_type,status,created_at,updated_at,runtime_group_id) VALUES(?,'ws',?,'XAUUSD','BUY','MARKET',?,?,?,?)");
 const leg=db.prepare("INSERT INTO position_legs(id,workspace_id,position_group_id,target_index,lots,status,created_at,updated_at,closed_at,runtime_leg_id) VALUES(?,'ws',?,1,'0.1',?,?,?,?,?)");
 for(const [id,state,date] of [['old','CLOSED',old],['active','OPEN',old],['recent','CLOSED',recent],['pending','CLOSED',old]]){group.run('g-'+id,id,state,date,date,'g-'+id);leg.run('l-'+id,'g-'+id,state,date,date,state==='CLOSED'?date:null,'l-'+id);}
 const delivery=db.prepare("INSERT INTO destination_deliveries(id,workspace_id,trading_event_id,destination_type,idempotency_key,status,request_payload,response_payload,created_at,updated_at) VALUES(?,'ws',?,'telegram',?,?,'{\"request\":1}','{\"result\":1}',?,?)");
 for(const [id,status,date] of [['old','SUCCEEDED',old],['pending','PENDING',old],['active','SUCCEEDED',old],['recent','SUCCEEDED',recent],['oldUnresolved','UNCERTAIN',old]])delivery.run('d-'+id,id,'key-'+id,status,date,date);
 const revision=db.prepare("INSERT INTO trading_event_revisions(id,workspace_id,trading_event_id,revision_key,source_type,external_event_id,received_at,created_at,raw_text,processing_status) VALUES(?,'ws',?,?,'telegram',?,?,?,'edited','READY')");
 revision.run('r-old','old','r-old','old',old,old);revision.run('r-recent','oldRecentRevision','r-recent','oldRecentRevision',recent,recent);
 db.prepare("INSERT INTO operation_journal(id,workspace_id,evidence_key,correlation_id,stage,operation,status,observed_at) VALUES('log-old','ws','old','old','INGRESS','notice','SUCCEEDED',?),('log-recent','ws','recent','recent','INGRESS','notice','SUCCEEDED',?),('log-uncertain','ws','uncertain','uncertain','BROKER_EXECUTION','execute','UNCERTAIN',?)").run(old,recent,old);
 return db;
}
const run=db=>Object.fromEntries(RETENTION_STEPS.map(step=>[step.table,Number(db.prepare(historyMutationSql(step)).run({'?1':cutoff,'?2':0,'?3':9999}).changes)]));
test('five-day cleanup protects all live state, unresolved delivery, recent revisions and credentials',()=>{const db=fixture();try{
 assert.deepEqual(run(db),Object.fromEntries(RETENTION_STEPS.map(x=>[x.table,0])));
 db.prepare("INSERT INTO trading_replication_checkpoints VALUES(?,'d1_to_postgres',1,500,?)").run(RETIRED_HISTORY_CONSUMER,recent);
 for(const step of RETENTION_STEPS)assert.equal(typeof db.prepare(historyCandidateSql(step)).get({'?1':cutoff,'?2':0,'?3':9999}).n,'number');
 const changed=run(db);assert.deepEqual(changed,{operation_journal:1,position_groups:1,trading_events:1,trading_event_revisions:1,destination_deliveries:1});
 assert.equal(db.prepare("SELECT COUNT(*) n FROM position_legs WHERE id='l-old'").get().n,0);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM position_groups").get().n,3);
 const oldRow=db.prepare("SELECT raw_text,structured_payload,processing_status,external_event_id FROM trading_events WHERE id='old'").get();assert.equal(oldRow.raw_text,null);assert.equal(oldRow.structured_payload,'{}');assert.equal(oldRow.processing_status,'RETIRED');assert.equal(oldRow.external_event_id,'old');
 assert.equal(db.prepare("SELECT COUNT(*) n FROM trading_events WHERE processing_status='READY' AND raw_text IS NOT NULL").get().n,5);
 assert.equal(db.prepare("SELECT request_payload FROM destination_deliveries WHERE id='d-old'").get().request_payload,null);
 assert.equal(db.prepare("SELECT request_payload FROM destination_deliveries WHERE id='d-pending'").get().request_payload,'{"request":1}');
 assert.equal(db.prepare("SELECT secret_ciphertext FROM source_connections WHERE id='src'").get().secret_ciphertext,'protected');
 assert.equal(db.prepare("SELECT display_name FROM trading_workspace_access WHERE id='ws'").get().display_name,'Keep portal');
 assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
 assert.deepEqual(run(db),Object.fromEntries(RETENTION_STEPS.map(x=>[x.table,0])));
 }finally{db.close()}});
