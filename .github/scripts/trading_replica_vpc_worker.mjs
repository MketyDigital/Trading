import {Client} from 'pg';
export default {async fetch(request,env){
 if(request.method!=='POST'||!env.PROBE_TOKEN||request.headers.get('Authorization')!=='Bearer '+env.PROBE_TOKEN)return new Response(null,{status:404});
 let client,stage='connect';
 try{
 client=new Client({connectionString:env.TRADING_PG.connectionString,connectionTimeoutMillis:8000,query_timeout:8000});
 await client.connect();
 stage='identity';await client.query('BEGIN READ ONLY');
 const row=(await client.query(`SELECT current_database()='mkety' AS database_ok,current_user='trading_replica_vpc' AS role_ok,
 current_setting('transaction_read_only')='on' AS read_only,
 COALESCE((SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls OR rolreplication FROM pg_roles WHERE rolname=current_user),true) AS elevated,
 has_table_privilege(current_user,'trading_storage.trading_events','INSERT') AS can_replay,
 has_column_privilege(current_user,'trading_storage.authority_control','writes_fenced','UPDATE') AS can_unfence,
 has_schema_privilege(current_user,'public','CREATE') AS public_create`)).rows[0];
 await client.query('ROLLBACK');
 if(!row?.database_ok||!row.role_ok||!row.read_only||row.elevated||!row.can_replay||row.can_unfence||row.public_create)throw Error('restricted identity gate');
 stage='lock';await client.query('BEGIN');
 const a=(await client.query('SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage.authority_control WHERE singleton_id=1 FOR SHARE')).rows[0];
 await client.query('ROLLBACK');
 if(a?.active_authority!=='d1'||Number(a.authority_epoch)!==1||a.writes_fenced!==true)throw Error('standby fence gate');
 return Response.json({ok:true,restrictedRole:true,readOnly:true,authority:'d1',epoch:1,fenced:true,lockVerified:true},{headers:{'Cache-Control':'no-store'}});
 }catch(e){const code=String(e?.code||'');return Response.json({ok:false,stage,code:/^[A-Z0-9]{5}$/.test(code)?code:'SAFETY_GATE'},{headers:{'Cache-Control':'no-store'}});}
 finally{if(client)await client.end().catch(()=>{});}
}};
