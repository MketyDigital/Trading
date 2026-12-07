import {Client} from 'pg';
import {DIRTY_TABLES,dirtyTableSpec} from '../src/persistence/trading_dirty_keys.js';
export default {async fetch(req,env){
 if(req.method!=='POST'||!env.PROBE_TOKEN||req.headers.get('Authorization')!=='Bearer '+env.PROBE_TOKEN)return new Response(null,{status:404});
 let client,stage='d1_control';
 try{
  const d=await env.DB.prepare('SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage_control WHERE singleton_id=1').first();
  if(d?.active_authority!=='d1'||Number(d.authority_epoch)!==1||Number(d.writes_fenced)!==0)throw Error('source control');
  stage='d1_scope';
  const schema=(await env.DB.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()).results.map(x=>x.name);
  const tableNames=DIRTY_TABLES.map(t=>dirtyTableSpec(t).target);
  if(DIRTY_TABLES.some(t=>!schema.includes(t)))throw Error('source scope');
  const counts=(await env.DB.batch(DIRTY_TABLES.map(t=>env.DB.prepare('SELECT COUNT(*) AS n FROM "'+t+'"')))).map(x=>Number(x.results[0].n));
  const logs=await env.DB.prepare('SELECT COUNT(*) AS n FROM operation_journal').first();
  const journal=await env.DB.prepare('SELECT COUNT(*) AS n FROM trading_replication_journal').first();
  stage='pg_connect';client=new Client({connectionString:env.TRADING_PG.connectionString,connectionTimeoutMillis:8000,query_timeout:15000});await client.connect();
  await client.query('BEGIN READ ONLY');
  stage='pg_identity';
  const id=(await client.query("SELECT current_database()='mkety' AS database_ok,current_user='trading_replica_vpc' AS role_ok,(SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls FROM pg_roles WHERE rolname=current_user) AS elevated,has_column_privilege(current_user,'trading_storage.authority_control','writes_fenced','UPDATE') AS can_promote,has_schema_privilege(current_user,'public','CREATE') AS public_create")).rows[0];
  const control=(await client.query('SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage.authority_control WHERE singleton_id=1')).rows[0];
  if(!id.database_ok||!id.role_ok||id.elevated!==false||id.can_promote||id.public_create||control?.active_authority!=='d1'||Number(control.authority_epoch)!==1||control.writes_fenced!==true)throw Error('target control');
  stage='pg_scope';
  const permissions=(await client.query("SELECT name,has_table_privilege(current_user,'trading_storage.'||name,'SELECT') AS readable,has_table_privilege(current_user,'trading_storage.'||name,'INSERT') AND has_table_privilege(current_user,'trading_storage.'||name,'UPDATE') AND has_table_privilege(current_user,'trading_storage.'||name,'DELETE') AS writable FROM unnest($1::text[]) AS t(name)",[tableNames])).rows;
  const missing=permissions.filter(x=>!x.readable||!x.writable).map(x=>x.name);
  const targetCounts={};for(const t of permissions.filter(x=>x.readable)){targetCounts[t.name]=Number((await client.query('SELECT count(*)::integer AS n FROM trading_storage."'+t.name+'"')).rows[0].n);}
  const reverseTriggers=Number((await client.query("SELECT count(*)::integer n FROM pg_trigger g JOIN pg_class c ON c.oid=g.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='trading_storage' AND c.relname=ANY($1::text[]) AND g.tgname='standby_dirty' AND g.tgenabled='O' AND NOT g.tgisinternal",[tableNames])).rows[0].n);
  await client.query('ROLLBACK');
  let baseline=null,pending=null;
  if(schema.includes('trading_standby_bootstrap')&&schema.includes('trading_standby_dirty_keys')){
   baseline=await env.DB.prepare('SELECT phase,table_index AS tableIndex FROM trading_standby_bootstrap WHERE authority_epoch=1').first();
   pending=Number((await env.DB.prepare('SELECT count(*) AS n FROM trading_standby_dirty_keys WHERE authority_epoch=1').first()).n);
  }
  const operational=(await env.DB.batch([
   env.DB.prepare("SELECT status,COUNT(*) AS n FROM destination_deliveries WHERE status IN ('PENDING','UNCERTAIN','RETRYABLE') OR failure_class='STATE_BINDING_PENDING' GROUP BY status"),
   env.DB.prepare("SELECT COUNT(*) AS n FROM destination_deliveries WHERE failure_class='STATE_BINDING_PENDING'"),
   env.DB.prepare("SELECT COUNT(*) AS n FROM destination_deliveries WHERE lease_expires_at IS NOT NULL AND julianday(lease_expires_at)>=julianday('now')"),
   env.DB.prepare("SELECT source_family,provider_type,COUNT(*) AS n FROM source_connections WHERE is_active=1 GROUP BY source_family,provider_type"),
   env.DB.prepare("SELECT platform,provider_mode,COUNT(*) AS n FROM trade_accounts WHERE is_active=1 AND execution_enabled=1 GROUP BY platform,provider_mode"),
   env.DB.prepare("SELECT enabled FROM trading_runtime_controls WHERE control_key='live_broker_execution_enabled'"),
   env.DB.prepare("SELECT destination_type,status,COALESCE(failure_class,'NONE') AS failure_class,COUNT(*) AS n,MIN(created_at) AS oldest,MAX(updated_at) AS newest FROM destination_deliveries WHERE status IN ('PENDING','UNCERTAIN','RETRYABLE') OR failure_class='STATE_BINDING_PENDING' OR lease_expires_at IS NOT NULL GROUP BY destination_type,status,failure_class"),
   env.DB.prepare("SELECT COUNT(*) AS n FROM destination_deliveries WHERE lease_expires_at IS NOT NULL")
  ])).map(r=>r.results);
  const switchPreflight={deliveryStates:Object.fromEntries(operational[0].map(r=>[r.status,Number(r.n)])),bindingPending:Number(operational[1][0].n),activeDeliveryLeases:Number(operational[2][0].n),activeSourceTypes:operational[3],activeExecutionAccountTypes:operational[4],liveExecutionDisabled:Number(operational[5][0]?.enabled)===0,unsettledDeliveryGroups:operational[6],retainedDeliveryLeases:Number(operational[7][0].n),quiescenceVerified:false};
  // Aggregate fresh execution evidence only; no signal text, credentials,
  // account identifiers, replay, broker requests or additional stored logs.
  const recent=(await env.DB.batch([
   env.DB.prepare("SELECT processing_status,COUNT(*) AS n FROM trading_events WHERE julianday(received_at)>=julianday('now','-60 minutes') GROUP BY processing_status"),
   env.DB.prepare("SELECT destination_type,status,COUNT(*) AS n FROM destination_deliveries WHERE julianday(created_at)>=julianday('now','-60 minutes') GROUP BY destination_type,status"),
   env.DB.prepare("SELECT COUNT(*) AS n FROM position_groups WHERE julianday(created_at)>=julianday('now','-60 minutes')")
  ])).map(r=>r.results);
  const recentExecution={windowMinutes:60,events:recent[0],deliveries:recent[1],newGroups:Number(recent[2][0].n)};
  return Response.json({ok:true,authority:'d1',epoch:1,pgFenced:true,sourceRows:counts.reduce((a,b)=>a+b,0),sourceCounts:Object.fromEntries(DIRTY_TABLES.map((t,i)=>[t,counts[i]])),targetCounts,missingReplicaPrivileges:missing,diagnosticRows:Number(logs.n),journalRows:Number(journal.n),captureInstalled:schema.includes('trading_standby_dirty_keys'),baseline,pending,reverseTriggers,switchPreflight,recentExecution,promotionReady:false},{headers:{'Cache-Control':'no-store'}});
 }catch(e){const code=String(e?.code||'');return Response.json({ok:false,stage,code:/^[0-9A-Z]{5}$/.test(code)?code:'SAFETY_GATE'},{headers:{'Cache-Control':'no-store'}});}
 finally{await client?.end().catch(()=>{});}
}};
