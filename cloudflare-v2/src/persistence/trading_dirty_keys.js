import {REBASELINE_TABLES,rebaselineTargetTable} from './trading_rebaseline_scope.js';

// Candidate current-state replication: one pending identity per row, not
// one historical payload per mutation. Installation is an explicit gate;
// no production migration or consumer activation is performed by this module.
export const DIRTY_TABLES=Object.freeze(REBASELINE_TABLES.filter(t=>t!=='operation_journal'));
export const D1_DIRTY_TABLE='trading_standby_dirty_keys';
export const PG_DIRTY_TABLE='standby_dirty_keys';
const keyFor=t=>t==='trading_runtime_controls'?'control_key':t==='orphan_signal_recovery_cursors'?'cursor_key':'id';
const ident=v=>{if(!/^[a-z_][a-z0-9_]*$/.test(v))throw Error('Invalid standby identifier');return '"'+v+'"';};
export function dirtyTableSpec(table){
 if(!DIRTY_TABLES.includes(table))throw Error('Unapproved standby table');
 return {source:table,target:rebaselineTargetTable(table),key:keyFor(table)};
}
export function d1DirtyCaptureDDL(){
 const ddl=[`CREATE TABLE IF NOT EXISTS ${D1_DIRTY_TABLE} (
  authority_epoch INTEGER NOT NULL CHECK(authority_epoch>0),
  table_name TEXT NOT NULL CHECK(table_name IN (${DIRTY_TABLES.map(t=>"'"+t+"'").join(',')})),
  row_key TEXT NOT NULL CHECK(length(row_key)>0),
  change_token TEXT NOT NULL CHECK(length(change_token)=32),
  PRIMARY KEY(authority_epoch,table_name,row_key)
 ) WITHOUT ROWID`, `CREATE TABLE IF NOT EXISTS trading_standby_apply_guard (id INTEGER PRIMARY KEY CHECK(id=1))`];
 const mark=(table,row,when='1')=>`INSERT INTO ${D1_DIRTY_TABLE}(authority_epoch,table_name,row_key,change_token)
 SELECT authority_epoch,'${table}',CAST(${row}.${ident(keyFor(table))} AS TEXT),lower(hex(randomblob(16)))
 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND writes_fenced=0 AND (${when})
 ON CONFLICT(authority_epoch,table_name,row_key) DO UPDATE SET change_token=excluded.change_token;`;
 for(const table of DIRTY_TABLES){
  const key=ident(keyFor(table));
  for(const event of ['INSERT','UPDATE','DELETE']){
   const body=event==='DELETE'?mark(table,'OLD'):event==='UPDATE'?mark(table,'OLD',`OLD.${key} IS NOT NEW.${key}`)+mark(table,'NEW'):mark(table,'NEW');
   ddl.push(`CREATE TRIGGER IF NOT EXISTS ${ident('standby_dirty_'+table+'_'+event.toLowerCase())} AFTER ${event} ON ${ident(table)}
 BEGIN ${body} END`);
  }
 }
 return ddl;
}
export function postgresDirtyCaptureDDL(){
 const ddl=[`CREATE TABLE IF NOT EXISTS trading_storage.${PG_DIRTY_TABLE} (
 authority_epoch bigint NOT NULL CHECK(authority_epoch>0),table_name text NOT NULL CHECK(table_name IN (${DIRTY_TABLES.map(t=>"'"+t+"'").join(',')})),
 row_key text NOT NULL CHECK(length(row_key)>0),change_token uuid NOT NULL,
 PRIMARY KEY(authority_epoch,table_name,row_key)
 )`];
 // Invoker privileges; target replica writes do not generate reverse changes.
 // The future active Trading role needs explicit DML on the new queue only.
 ddl.push(`CREATE OR REPLACE FUNCTION trading_storage.mark_standby_dirty() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,trading_storage AS $$
 DECLARE epoch bigint; oldkey text; newkey text;
 BEGIN
 SELECT authority_epoch INTO epoch FROM trading_storage.authority_control WHERE singleton_id=1 AND active_authority='postgres' AND writes_fenced=false;
 IF NOT FOUND THEN RETURN NULL; END IF;
 IF TG_OP<>'INSERT' THEN oldkey:=to_jsonb(OLD)->>TG_ARGV[1]; END IF;
 IF TG_OP<>'DELETE' THEN newkey:=to_jsonb(NEW)->>TG_ARGV[1]; END IF;
 IF oldkey IS NOT NULL AND oldkey IS DISTINCT FROM newkey THEN
 INSERT INTO trading_storage.${PG_DIRTY_TABLE} VALUES(epoch,TG_ARGV[0],oldkey,gen_random_uuid()) ON CONFLICT(authority_epoch,table_name,row_key) DO UPDATE SET change_token=EXCLUDED.change_token;
 END IF;
 IF newkey IS NOT NULL THEN
 INSERT INTO trading_storage.${PG_DIRTY_TABLE} VALUES(epoch,TG_ARGV[0],newkey,gen_random_uuid()) ON CONFLICT(authority_epoch,table_name,row_key) DO UPDATE SET change_token=EXCLUDED.change_token;
 END IF;
 RETURN NULL;
 END $$`);
 for(const t of DIRTY_TABLES){const {target,key}=dirtyTableSpec(t);ddl.push(`DROP TRIGGER IF EXISTS standby_dirty ON trading_storage.${ident(target)}`);ddl.push(`CREATE TRIGGER standby_dirty AFTER INSERT OR UPDATE OR DELETE ON trading_storage.${ident(target)} FOR EACH ROW EXECUTE FUNCTION trading_storage.mark_standby_dirty('${t}','${key}')`);}
 return ddl;
}
function validateAck({authorityEpoch,tableName,rowKey,changeToken}){
 dirtyTableSpec(tableName);
 if(!Number.isSafeInteger(authorityEpoch)||authorityEpoch<1||typeof rowKey!=='string'||!rowKey||typeof changeToken!=='string'||!(/^[a-f0-9]{32}$/i.test(changeToken)||/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(changeToken)))throw Error('Invalid standby acknowledgement');
}
export function prepareD1DirtyAcknowledgement(db,identity){
 validateAck(identity);
 const {authorityEpoch,tableName,rowKey,changeToken}=identity;
 // Delete only the exact version committed by the passive target. A write
 // during transfer, or delete/reinsert of the same key, gets a new token.
 return db.prepare(`DELETE FROM ${D1_DIRTY_TABLE} WHERE authority_epoch=? AND table_name=? AND row_key=? AND change_token=?
 AND EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=? AND writes_fenced=0)`).bind(authorityEpoch,tableName,rowKey,changeToken,authorityEpoch);
}
export async function acknowledgePostgresDirty(query,identity){
 validateAck(identity);
 const {authorityEpoch,tableName,rowKey,changeToken}=identity;
 const r=await query(`DELETE FROM trading_storage.${PG_DIRTY_TABLE} WHERE authority_epoch=$1 AND table_name=$2 AND row_key=$3 AND change_token=$4::uuid
 AND EXISTS(SELECT 1 FROM trading_storage.authority_control WHERE singleton_id=1 AND active_authority='postgres' AND authority_epoch=$1 AND writes_fenced=false)`,[authorityEpoch,tableName,rowKey,changeToken]);
 return Number(r.rowCount||0)===1;
}
