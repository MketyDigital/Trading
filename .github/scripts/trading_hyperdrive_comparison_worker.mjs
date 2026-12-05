import {Client} from 'pg';
const identitySql=`SELECT current_database()='mkety' AS expected_database,
 current_setting('transaction_read_only')='on' AS read_only,
 COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname=current_user),true) AS superuser,
 COALESCE((SELECT rolcreatedb OR rolcreaterole OR rolbypassrls FROM pg_roles WHERE rolname=current_user),true) AS elevated,
 to_regclass('trading_storage.authority_control') IS NOT NULL AS trading_schema,
 has_schema_privilege(current_user,'trading_storage','USAGE') AS schema_usage,
 has_table_privilege(current_user,'trading_storage.trading_events','INSERT') AS event_insert,
 has_table_privilege(current_user,'trading_storage.position_groups','UPDATE') AS position_update,
 has_schema_privilege(current_user,'public','CREATE') AS public_create`;
async function probe(binding){
 let client,stage='connect';
 try{
 client=new Client({connectionString:binding.connectionString,connectionTimeoutMillis:8000,query_timeout:8000});
 await client.connect();
 stage='begin';await client.query('BEGIN READ ONLY');
 stage='identity';const row=(await client.query(identitySql)).rows[0];
 stage='authority';const auth=(await client.query('SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage.authority_control WHERE singleton_id=1')).rows[0];
 await client.query('ROLLBACK');
 return {ok:true,expectedDatabase:row.expected_database===true,readOnly:row.read_only===true,superuser:row.superuser===true,elevated:row.elevated===true,tradingSchema:row.trading_schema===true,schemaUsage:row.schema_usage===true,eventInsert:row.event_insert===true,positionUpdate:row.position_update===true,publicCreate:row.public_create===true,authority:auth?.active_authority==='d1'?'d1':auth?.active_authority==='postgres'?'postgres':'unknown',epoch:Number(auth?.authority_epoch),fenced:auth?.writes_fenced===true};
 }catch(e){const code=String(e?.code||'');return{ok:false,stage,code:/^[A-Z0-9]{5}$/.test(code)?code:'UNKNOWN'};}
 finally{if(client)await client.end().catch(()=>{});}
}
export default {async fetch(request,env){
 if(request.method!=='POST'||!env.PROBE_TOKEN||request.headers.get('Authorization')!=='Bearer '+env.PROBE_TOKEN)return new Response(null,{status:404});
 const legacy=await probe(env.LEGACY),modern=await probe(env.MODERN);
 return Response.json({legacy,modern},{headers:{'Cache-Control':'no-store'}});
}};
