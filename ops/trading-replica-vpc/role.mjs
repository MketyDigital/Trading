import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
export const REPLICA_ROLE='trading_replica_vpc';
// Only the current D1 -> PostgreSQL appliers, not ownership, schema migration,
// authority switching, reverse journal creation or unrelated Mkety schemas.
export const REPLICA_TABLES=Object.freeze([
 'workspaces','vip_members','bank_deposits','trading_workspace_access',
 'source_connections','trading_events','destination_deliveries',
 'trading_workspace_memberships','trading_workspace_hostnames','trading_access_codes',
 'trading_access_code_redemptions','trading_destination_templates','trading_ctrader_oauth_states',
 'trading_ingress_collectors','source_feeds','trading_destination_connections',
 'trading_event_revisions','orphan_signal_recovery_cursors','ai_providers','trade_accounts',
 'position_groups','position_legs','trading_destinations','source_destination_routes',
 'operation_journal','trading_account_followers','runtime_controls'
]);
const qualified=REPLICA_TABLES.map(t=>'trading_storage.'+t).join(', ');
const validPassword=p=>typeof p==='string'&&/^[a-f0-9]{64}$/.test(p);
// Send a SCRAM verifier, not the plaintext password, to CREATE ROLE.
export function scramVerifier(password,salt=randomBytes(16)){
 if(!validPassword(password))throw Error('invalid generated replica password');
 const salted=pbkdf2Sync(password,salt,4096,32,'sha256');
 const key=createHmac('sha256',salted).update('Client Key').digest();
 const stored=createHash('sha256').update(key).digest('base64');
 const server=createHmac('sha256',salted).update('Server Key').digest('base64');
 return 'SCRAM-SHA-256$4096:'+salt.toString('base64')+'$'+stored+':'+server;
}
export async function provisionReplicaRole(client,{password,expectedDatabase='mkety',recoverExisting=false}={}){
 if(!validPassword(password)||!['mkety','trading_ci'].includes(expectedDatabase))throw Error('invalid replica bootstrap inputs');
 let stage='begin',begun=false;
 try{
 await client.query('BEGIN');begun=true;
 await client.query("SET LOCAL lock_timeout='5s'");
 await client.query("SET LOCAL statement_timeout='15s'");
 await client.query("SELECT pg_advisory_xact_lock(hashtext('mkety.trading_replica_vpc.provision'))");
 stage='identity';
 const id=(await client.query(`SELECT current_database() AS database, (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS admin,
 (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname='trading_storage') AS owner,
 EXISTS(SELECT 1 FROM pg_roles WHERE rolname='trading_replica_vpc') AS existing`)).rows[0];
 if(id.database!==expectedDatabase||id.admin!==true||id.owner!=='trading_owner'||id.existing!==recoverExisting)throw Error('existing role or unexpected database identity');
 const auth=(await client.query('SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage.authority_control WHERE singleton_id=1 FOR SHARE')).rows[0];
 if(auth?.active_authority!=='d1'||Number(auth.authority_epoch)!==1||auth.writes_fenced!==true)throw Error('standby fence not verified');
 const tables=(await client.query("SELECT c.relname AS name,pg_get_userbyid(c.relowner) AS owner FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='trading_storage' AND c.relkind IN ('r','p')")).rows;
 for(const table of [...REPLICA_TABLES,'authority_control'])if(!tables.some(t=>t.name===table&&t.owner==='trading_owner'))throw Error('reviewed table ownership not confirmed');
 if(!recoverExisting){
 stage='create_restricted_role';
 await client.query("CREATE ROLE trading_replica_vpc LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT NOREPLICATION CONNECTION LIMIT 8 PASSWORD '"+scramVerifier(password)+"'");
 await client.query('GRANT USAGE ON SCHEMA trading_storage TO trading_replica_vpc');
 await client.query('GRANT SELECT,INSERT,UPDATE,DELETE ON '+qualified+' TO trading_replica_vpc');
 await client.query('GRANT SELECT ON trading_storage.authority_control TO trading_replica_vpc');
 // SELECT FOR SHARE requires UPDATE on at least one column. Only the
 // non-authority timestamp is granted; the role cannot change the epoch,
 // active authority, schema version, singleton identity or writes fence.
 await client.query('GRANT UPDATE(updated_at) ON trading_storage.authority_control TO trading_replica_vpc');
 await client.query('ALTER ROLE trading_replica_vpc SET search_path TO pg_catalog,trading_storage');
 }
 stage='verify_scope';
 const checks=(await client.query(`SELECT
   EXISTS(SELECT 1 FROM pg_roles WHERE rolname='trading_replica_vpc' AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls OR rolreplication OR rolinherit OR NOT rolcanlogin)) AS elevated,
   EXISTS(SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname='trading_replica_vpc') OR roleid=(SELECT oid FROM pg_roles WHERE rolname='trading_replica_vpc')) AS member,
   EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname<>'information_schema' AND has_schema_privilege('trading_replica_vpc',n.oid,'CREATE')) AS schema_create,
   EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema','trading_storage') AND n.nspname NOT LIKE 'pg_%' AND c.relkind IN ('r','p','v','m','f','S') AND has_schema_privilege('trading_replica_vpc',n.oid,'USAGE') AND CASE WHEN c.relkind='S' THEN has_sequence_privilege('trading_replica_vpc',c.oid,'USAGE,SELECT,UPDATE') ELSE has_table_privilege('trading_replica_vpc',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR has_any_column_privilege('trading_replica_vpc',c.oid,'SELECT,INSERT,UPDATE,REFERENCES') END) AS external_data,
   EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema','trading_storage') AND n.nspname NOT LIKE 'pg_%' AND p.prosecdef AND has_schema_privilege('trading_replica_vpc',n.oid,'USAGE') AND has_function_privilege('trading_replica_vpc',p.oid,'EXECUTE')) AS external_definer,
   has_column_privilege('trading_replica_vpc','trading_storage.authority_control','active_authority','UPDATE') OR has_column_privilege('trading_replica_vpc','trading_storage.authority_control','authority_epoch','UPDATE') OR has_column_privilege('trading_replica_vpc','trading_storage.authority_control','writes_fenced','UPDATE') AS authority_write,
   has_table_privilege('trading_replica_vpc','trading_storage.replication_journal','INSERT,UPDATE,DELETE') AS reverse_journal_write,
   has_table_privilege('trading_replica_vpc','trading_storage.schema_migrations','INSERT,UPDATE,DELETE') AS migrations_write
 `)).rows[0];
 if(!checks||Object.values(checks).some(x=>x!==false))throw Error('unexpected effective replica privileges');
 await client.query('SET LOCAL ROLE trading_replica_vpc');
 const guard=(await client.query('SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage.authority_control WHERE singleton_id=1 FOR SHARE')).rows[0];
 if(guard?.active_authority!=='d1'||Number(guard.authority_epoch)!==1||guard.writes_fenced!==true)throw Error('replica lock guard failed');
 const grants=(await client.query("SELECT count(*)::integer AS count FROM unnest($1::text[]) AS t(name) WHERE has_table_privilege(current_user,'trading_storage.'||t.name,'SELECT') AND has_table_privilege(current_user,'trading_storage.'||t.name,'INSERT') AND has_table_privilege(current_user,'trading_storage.'||t.name,'UPDATE') AND has_table_privilege(current_user,'trading_storage.'||t.name,'DELETE')",[REPLICA_TABLES])).rows[0];
 if(grants.count!==REPLICA_TABLES.length)throw Error('replica DML grant verification failed');
 await client.query('RESET ROLE');
 if(recoverExisting){
 stage='recovery_scope';
 const recovery=(await client.query(`SELECT
  EXISTS(SELECT 1 FROM pg_stat_activity WHERE usename='trading_replica_vpc') AS active,
  EXISTS(SELECT 1 FROM pg_shdepend WHERE refclassid='pg_authid'::regclass AND refobjid=(SELECT oid FROM pg_roles WHERE rolname='trading_replica_vpc') AND deptype='o') AS owns,
  EXISTS(SELECT 1 FROM pg_roles WHERE rolname='trading_replica_vpc' AND rolconnlimit<>8) AS changed_limit,
  EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='trading_storage' AND c.relkind IN ('r','p','v','m','f') AND NOT(c.relname=ANY($1::text[]) OR c.relname='authority_control') AND (has_table_privilege('trading_replica_vpc',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR has_any_column_privilege('trading_replica_vpc',c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))) AS extra_tables,
  EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='trading_storage' AND c.relname=ANY($1::text[]) AND has_table_privilege('trading_replica_vpc',c.oid,'TRUNCATE,REFERENCES,TRIGGER')) AS extra_grants,
  EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid='trading_storage.authority_control'::regclass AND a.attnum>0 AND NOT a.attisdropped AND a.attname<>'updated_at' AND has_column_privilege('trading_replica_vpc',a.attrelid,a.attnum,'UPDATE')) AS extra_authority_update,
  has_table_privilege('trading_replica_vpc','trading_storage.authority_control','INSERT,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS extra_authority_grants
 `,[REPLICA_TABLES])).rows[0];
 if(!recovery||Object.values(recovery).some(x=>x!==false))throw Error('existing role is not an unused restricted candidate');
 stage='rotate_candidate_password';
 await client.query("ALTER ROLE trading_replica_vpc PASSWORD '"+scramVerifier(password)+"'");
 }
 await client.query('COMMIT');begun=false;
 return {role:REPLICA_ROLE,tables:REPLICA_TABLES.length,authorityFence:true,externalAccess:false,elevated:false};
 }catch(e){
 if(begun)await client.query('ROLLBACK').catch(()=>{});
 const code=String(e?.code||'');
 throw Error('Replica role provisioning failed at '+stage+' ('+(/^[0-9A-Z]{5}$/.test(code)?code:'SAFETY_GATE')+')');
 }
}
