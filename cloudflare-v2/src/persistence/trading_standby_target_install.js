import {DIRTY_TABLES,dirtyTableSpec,postgresDirtyCaptureDDL} from './trading_dirty_keys.js';
// Admin-only maintenance entrypoint. The passive connection remains a
// replica, never receives promotion authority or privileges outside Trading.
const role='trading_replica_vpc';
const tables=DIRTY_TABLES.map(t=>dirtyTableSpec(t).target);
const extra=['signal_routes','signal_logs'];
const ident=x=>{if(!/^[a-z_][a-z0-9_]*$/.test(x))throw Error('Invalid scoped identifier');return '"'+x+'"';};
export async function prepareTradingStandbyTarget(client,{expectedDatabase='mkety',prepareReverse=false}={}){
 if(!['mkety','trading_ci'].includes(expectedDatabase))throw Error('Unexpected target database');
 await client.query('BEGIN');
 try{
  await client.query("SET LOCAL lock_timeout='5s'");
  await client.query("SET LOCAL statement_timeout='30s'");
  await client.query("SELECT pg_advisory_xact_lock(hashtext('mkety.trading.standby.install'))");
  const identity=(await client.query("SELECT current_database() AS db,(SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS admin,(SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname='trading_storage') AS owner")).rows[0];
  if(identity?.db!==expectedDatabase||identity.admin!==true||identity.owner!=='trading_owner')throw Error('Trading owner identity gate');
  const control=(await client.query('SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage.authority_control WHERE singleton_id=1 FOR UPDATE')).rows[0];
  if(control?.active_authority!=='d1'||Number(control.authority_epoch)!==1||control.writes_fenced!==true)throw Error('Passive target fence required');
  const owned=(await client.query("SELECT c.relname AS name,pg_get_userbyid(c.relowner) AS owner FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='trading_storage' AND c.relkind IN ('r','p')")).rows;
  if([...tables,'operation_journal','authority_control'].some(name=>!owned.some(x=>x.name===name&&x.owner==='trading_owner')))throw Error('Trading target ownership mismatch');
  if(owned.some(x=>x.name==='standby_dirty_keys'&&x.owner!=='trading_owner'))throw Error('Unexpected standby queue ownership');
  const current=(await client.query("SELECT rolname,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,rolinherit,rolcanlogin FROM pg_roles WHERE rolname=$1",[role])).rows[0];
  if(current?.rolname!==role||!current.rolcanlogin||['rolsuper','rolcreatedb','rolcreaterole','rolreplication','rolbypassrls','rolinherit'].some(x=>current[x]!==false))throw Error('Restricted replica role mismatch');
  const forbidden=(await client.query("SELECT has_column_privilege($1,'trading_storage.authority_control','active_authority','UPDATE') OR has_column_privilege($1,'trading_storage.authority_control','authority_epoch','UPDATE') OR has_column_privilege($1,'trading_storage.authority_control','writes_fenced','UPDATE') AS promotion,has_schema_privilege($1,'public','CREATE') AS public_create,EXISTS(SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=$1)) AS memberships",[role])).rows[0];
  if(!forbidden||Object.values(forbidden).some(x=>x!==false))throw Error('Unexpected replica privilege');
  const outside=(await client.query(`SELECT
   EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname<>'information_schema' AND has_schema_privilege($1,n.oid,'CREATE')) AS schema_create,
   EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema','trading_storage') AND n.nspname NOT LIKE 'pg_%' AND c.relkind IN ('r','p','v','m','f','S') AND has_schema_privilege($1,n.oid,'USAGE') AND CASE WHEN c.relkind='S' THEN has_sequence_privilege($1,c.oid,'USAGE,SELECT,UPDATE') ELSE has_table_privilege($1,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR has_any_column_privilege($1,c.oid,'SELECT,INSERT,UPDATE,REFERENCES') END) AS external_data,
   EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema','trading_storage') AND n.nspname NOT LIKE 'pg_%' AND p.prosecdef AND has_schema_privilege($1,n.oid,'USAGE') AND has_function_privilege($1,p.oid,'EXECUTE')) AS external_definer
  `,[role])).rows[0];
  if(!outside||Object.values(outside).some(x=>x!==false))throw Error('Replica isolation gate');
  let removed=0;
  if(prepareReverse){
   // Do not reinstall triggers or touch business tables on the synchronized
   // standby. Extend only the existing Trading runtime role to the compact
   // queue, and constrain it to the active PostgreSQL epoch with RLS.
   if(!owned.some(x=>x.name==='standby_dirty_keys'&&x.owner==='trading_owner'))throw Error('Reverse queue ownership mismatch');
   const triggers=(await client.query("SELECT count(*)::integer AS n FROM pg_trigger g JOIN pg_class c ON c.oid=g.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_proc p ON p.oid=g.tgfoid JOIN pg_namespace pn ON pn.oid=p.pronamespace WHERE n.nspname='trading_storage' AND c.relname=ANY($1::text[]) AND g.tgname='standby_dirty' AND g.tgenabled='O' AND NOT g.tgisinternal AND pn.nspname='trading_storage' AND p.proname='mark_standby_dirty' AND NOT p.prosecdef",[tables])).rows[0];
   if(triggers?.n!==tables.length)throw Error('Reverse capture incomplete');
   await client.query('SET LOCAL ROLE trading_owner');
   const policies=(await client.query("SELECT policyname FROM pg_policies WHERE schemaname='trading_storage' AND tablename='standby_dirty_keys'")).rows;
   if(policies.some(p=>p.policyname!=='trading_active_epoch_queue'))throw Error('Unexpected reverse queue policy');
   await client.query('ALTER TABLE trading_storage.standby_dirty_keys ENABLE ROW LEVEL SECURITY');
   await client.query('DROP POLICY IF EXISTS trading_active_epoch_queue ON trading_storage.standby_dirty_keys');
   const active="EXISTS (SELECT 1 FROM trading_storage.authority_control a WHERE a.singleton_id=1 AND a.active_authority='postgres' AND a.writes_fenced=false AND a.authority_epoch=standby_dirty_keys.authority_epoch)";
   await client.query("CREATE POLICY trading_active_epoch_queue ON trading_storage.standby_dirty_keys FOR ALL TO trading_replica_vpc USING ("+active+") WITH CHECK ("+active+")");
   await client.query('REVOKE ALL ON trading_storage.standby_dirty_keys FROM PUBLIC');
   await client.query('GRANT SELECT,INSERT,UPDATE,DELETE ON trading_storage.standby_dirty_keys TO trading_replica_vpc');
   await client.query('RESET ROLE');
   const scoped=(await client.query("SELECT c.relrowsecurity AS rls,has_table_privilege($1,c.oid,'SELECT') AND has_table_privilege($1,c.oid,'INSERT') AND has_table_privilege($1,c.oid,'UPDATE') AND has_table_privilege($1,c.oid,'DELETE') AS dml,has_table_privilege($1,c.oid,'TRUNCATE,REFERENCES,TRIGGER') AS elevated FROM pg_class c WHERE c.oid='trading_storage.standby_dirty_keys'::regclass",[role])).rows[0];
   if(!scoped?.rls||!scoped.dml||scoped.elevated)throw Error('Reverse queue permission gate');
  }else{
   await client.query('SET LOCAL ROLE trading_owner');
   for(const ddl of postgresDirtyCaptureDDL())await client.query(ddl);
   await client.query('REVOKE ALL ON FUNCTION trading_storage.mark_standby_dirty() FROM PUBLIC');
   for(const name of extra)await client.query('GRANT SELECT,INSERT,UPDATE,DELETE ON trading_storage.'+ident(name)+' TO '+ident(role));
   removed=Number((await client.query('DELETE FROM trading_storage.operation_journal')).rowCount||0);
   await client.query('RESET ROLE');
  }
  const grants=(await client.query("SELECT count(*)::integer AS n FROM unnest($1::text[]) AS t(name) WHERE has_table_privilege($2,'trading_storage.'||name,'SELECT') AND has_table_privilege($2,'trading_storage.'||name,'INSERT') AND has_table_privilege($2,'trading_storage.'||name,'UPDATE') AND has_table_privilege($2,'trading_storage.'||name,'DELETE')",[tables,role])).rows[0];
  if(Number(grants?.n)!==tables.length)throw Error('Incomplete standby replica scope');
  const check=(await client.query("SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage.authority_control WHERE singleton_id=1")).rows[0];
  if(check?.active_authority!=='d1'||Number(check.authority_epoch)!==1||check.writes_fenced!==true)throw Error('Unexpected target authority transition');
  await client.query('COMMIT');
  return {ok:true,replicaTables:tables.length,operationLogsDeleted:removed,reverseQueuePrepared:prepareReverse,captureInstalled:true,promotionReady:false};
 }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}
}
