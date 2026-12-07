import { verifyTradingStorageAuthority } from './trading_storage_authority.js';
import { prepareD1ReplicationAppendStatements } from './d1_replication_journal.js';
import { appendPostgresReplicationEventInTransaction } from './postgres_replication_journal.js';

const FIELDS=new Set(['workspace_id','source_connection_id','source_feed_id','destination_id','route_name','priority','is_active','filters','created_at','updated_at']);
const SELECT='id,workspace_id,source_connection_id,source_feed_id,destination_id,route_name,priority,is_active,filters,created_at,updated_at';
function encode(row,d1){return Object.fromEntries(Object.entries(row).map(([k,v])=>[k,k==='filters'&&v!=null?JSON.stringify(v):typeof v==='boolean'&&d1?Number(v):v]));}
function decode(row){if(!row)return row;const out={...row};if(typeof out.filters==='string'){try{out.filters=JSON.parse(out.filters);}catch{out.filters={};}}if('is_active'in out)out.is_active=out.is_active===true||out.is_active===1||out.is_active==='1';return out;}
function validate(row){const out={};for(const [k,v] of Object.entries(row||{})){if(!FIELDS.has(k))throw new Error(`Unsupported route field: ${k}`);out[k]=v;}if(!out.workspace_id||!out.source_connection_id||!out.destination_id)throw new Error('Route workspace, source, and destination are required');if(out.source_feed_id==null)out.source_feed_id=null;if(out.filters==null)out.filters={};return out;}

/** Workspace-scoped route primitives; multi-row reconciles can sequence these narrow-first operations. */
export function createTradingRouteRepository({authority,postgresDatabase,idFactory=()=>globalThis.crypto.randomUUID(),now=()=>new Date().toISOString()}={}){
 if(!authority||!['d1','postgres'].includes(authority.kind))throw new TypeError('Resolved D1 or PostgreSQL authority is required');if(authority.kind==='postgres'&&!postgresDatabase)throw new TypeError('Connected PostgreSQL database is required');
 const d1=authority.kind==='d1',table=d1?'source_destination_routes':'trading_storage.source_destination_routes';
 async function rows(sql,params=[]){if(d1){const r=params.length?await authority.binding.prepare(sql).bind(...params).all():await authority.binding.prepare(sql).all();return r.results||[];}return(await postgresDatabase.query(sql,params)).rows||[];}
 async function write(event,statementOrCallback,{guardSql='',guardValues=[],journalFirst=false}={}){await verifyTradingStorageAuthority(authority,{postgresDatabase});if(d1){const authorityGuard=`EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=? AND writes_fenced=0)`;const guard=[guardSql,authorityGuard].filter(Boolean).map(x=>`(${x})`).join(' AND ');const journal=prepareD1ReplicationAppendStatements(authority.binding,event,{now:()=>now(),guardSql:guard,guardValues:[...guardValues,authority.authorityEpoch]});const statements=journalFirst?[...journal.statements,statementOrCallback]:[statementOrCallback,...journal.statements];const result=await authority.binding.batch(statements);const writeResult=result?.[journalFirst?2:0];if(Number(writeResult?.meta?.changes||0)!==1)throw new Error('Trading storage authority changed or route write did not apply');return;}await postgresDatabase.transaction(async q=>{const control=await q(`SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage.authority_control WHERE singleton_id=1 FOR SHARE`);const c=control.rows?.[0];if(!c||c.active_authority!=='postgres'||Number(c.authority_epoch)!==Number(authority.authorityEpoch)||c.writes_fenced!==false)throw new Error('Trading storage authority changed or is fenced');if(!await statementOrCallback(q))throw new Error('Route write did not apply');await appendPostgresReplicationEventInTransaction(q,event,{now:()=>new Date(now())});});}
 async function list(workspaceId){if(!workspaceId)return[];await verifyTradingStorageAuthority(authority,{postgresDatabase});const result=await rows(`SELECT ${SELECT} FROM ${table} WHERE workspace_id=${d1?'?':'$1'} ORDER BY priority ASC`,[String(workspaceId)]);return result.map(decode);}
 async function listActiveBySource(workspaceId,sourceId){if(!workspaceId||!sourceId)return[];await verifyTradingStorageAuthority(authority,{postgresDatabase});return(await rows(`SELECT ${SELECT} FROM ${table} WHERE workspace_id=${d1?'?':'$1'} AND source_connection_id=${d1?'?':'$2'} AND is_active=${d1?'1':'TRUE'} ORDER BY priority ASC`,[String(workspaceId),String(sourceId)])).map(decode);}
 async function listPair(workspaceId,sourceId,destinationId){if(!workspaceId||!sourceId||!destinationId)return[];await verifyTradingStorageAuthority(authority,{postgresDatabase});return(await rows(`SELECT ${SELECT} FROM ${table} WHERE workspace_id=${d1?'?':'$1'} AND source_connection_id=${d1?'?':'$2'} AND destination_id=${d1?'?':'$3'} ORDER BY priority ASC`,[String(workspaceId),String(sourceId),String(destinationId)])).map(decode);}
 async function validateAuthority(workspaceId,sourceId,destinationId,feedIds=[],retainedFeedIds=[]){await verifyTradingStorageAuthority(authority,{postgresDatabase});const source=(await rows(`SELECT id FROM ${d1?'source_connections':'trading_storage.source_connections'} WHERE workspace_id=${d1?'?':'$1'} AND id=${d1?'?':'$2'} LIMIT 1`,[String(workspaceId),String(sourceId)]))[0];const dest=(await rows(`SELECT id,destination_type FROM ${d1?'trading_destinations':'trading_storage.trading_destinations'} WHERE workspace_id=${d1?'?':'$1'} AND id=${d1?'?':'$2'} LIMIT 1`,[String(workspaceId),String(destinationId)]))[0];if(!source)return{ok:false,reason:'SOURCE_NOT_FOUND'};if(!dest)return{ok:false,reason:'DESTINATION_NOT_FOUND'};if(feedIds.length){const retained=new Set(retainedFeedIds.map(String));const ids=[...new Set(feedIds.map(String))];for(let offset=0;offset<ids.length;offset+=80){const chunk=ids.slice(offset,offset+80);const placeholders=chunk.map((_,i)=>d1?'?':String.fromCharCode(36)+(i+3)).join(',');const found=await rows(`SELECT id,is_active FROM ${d1?'source_feeds':'trading_storage.source_feeds'} WHERE workspace_id=${d1?'?':'$1'} AND source_connection_id=${d1?'?':'$2'} AND id IN (${placeholders})`,[String(workspaceId),String(sourceId),...chunk]);const valid=new Set(found.filter(feed=>feed.is_active===true||feed.is_active===1||retained.has(String(feed.id))).map(feed=>String(feed.id)));if(chunk.some(id=>!valid.has(id)))return{ok:false,reason:'SOURCE_FEED_SELECTION_INVALID'};}}return{ok:true,destinationType:dest.destination_type};}
 return{
  list,listActiveBySource,listPair,validateAuthority,

  async reconcileSelection(workspaceId, plan, expectedRows){
   await verifyTradingStorageAuthority(authority,{postgresDatabase});
   const ws=String(workspaceId), at=now();
   const expected=new Map(expectedRows.map(row=>[String(row.id),row]));
   const mutations=[];
   for(const id of plan.deleteIds)mutations.push({id:String(id),kind:'delete'});
   for(const item of plan.updates)mutations.push({id:String(item.id),kind:'update',patch:{...item.patch,updated_at:at}});
   for(const item of plan.inserts)mutations.push({id:String(idFactory()),kind:'insert',patch:validate({...item,workspace_id:ws,created_at:at,updated_at:at})});
   if(!mutations.length)return;
   if(mutations.some(m=>m.kind!=='insert'&&!expected.has(m.id)))throw Error('Route edit scope changed');
   const eventFor=m=>({authorityEpoch:authority.authorityEpoch,direction:d1?'d1_to_postgres':'postgres_to_d1',idempotencyKey:'route-reconcile:'+m.id+':'+idFactory(),entityType:'source_destination_route',entityId:m.id,operation:m.kind==='delete'?'delete':'upsert',payload:m.kind==='insert'?{id:m.id,row:m.patch}:m.kind==='delete'?{id:m.id,workspace_id:ws}:{id:m.id,workspace_id:ws,patch:m.patch}});
   if(d1){
    const auth="EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=? AND writes_fenced=0)";
    // Invalid guard value aborts the entire transactional batch.
    const guard=(condition,values)=>authority.binding.prepare("INSERT INTO trading_standby_apply_guard(id) SELECT CASE WHEN ("+condition+") THEN 1 ELSE 0 END ON CONFLICT(id) DO NOTHING").bind(...values);
    const statements=[guard(auth,[authority.authorityEpoch])];
    for(const [id,row] of expected) statements.push(guard("EXISTS(SELECT 1 FROM source_destination_routes WHERE workspace_id=? AND id=? AND updated_at IS ?)",[ws,id,row.updated_at??null]));
    for(const m of mutations){
     const e=eventFor(m), data=encode(m.patch||{},true),cols=Object.keys(data);
     const journal=prepareD1ReplicationAppendStatements(authority.binding,e,{now:()=>at,guardSql:auth,guardValues:[authority.authorityEpoch]});
     if(m.kind==='delete')statements.push(authority.binding.prepare("DELETE FROM source_destination_routes WHERE workspace_id=? AND id=?").bind(ws,m.id));
     else if(m.kind==='update')statements.push(authority.binding.prepare("UPDATE source_destination_routes SET "+cols.map(k=>k+'=?').join(',')+" WHERE workspace_id=? AND id=?").bind(...cols.map(k=>data[k]),ws,m.id));
     else statements.push(authority.binding.prepare("INSERT INTO source_destination_routes(id,"+cols.join(',')+") VALUES("+Array(cols.length+1).fill('?').join(',')+")").bind(m.id,...cols.map(k=>data[k])));
     statements.push(...journal.statements);
    }
    await authority.binding.batch(statements);
   }else await postgresDatabase.transaction(async q=>{
    const c=(await q("SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage.authority_control WHERE singleton_id=1 FOR SHARE")).rows[0];
    if(c?.active_authority!=='postgres'||Number(c.authority_epoch)!==authority.authorityEpoch||c.writes_fenced!==false)throw Error('Route authority changed');
    for(const [id,row] of expected){const found=(await q("SELECT updated_at FROM "+table+" WHERE workspace_id=$1 AND id=$2 FOR UPDATE",[ws,id])).rows[0];if(!found||new Date(found.updated_at).getTime()!==new Date(row.updated_at).getTime())throw Error('Route edit scope changed');}
    for(const m of mutations){const data=encode(m.patch||{},false),cols=Object.keys(data);let result;
     if(m.kind==='delete')result=await q("DELETE FROM "+table+" WHERE workspace_id=$1 AND id=$2",[ws,m.id]);
     else if(m.kind==='update')result=await q("UPDATE "+table+" SET "+cols.map((k,i)=>k+'=+(k==='filters'?'::jsonb':'')).join(',')+" WHERE workspace_id=$"+(cols.length+1)+" AND id=$"+(cols.length+2),[...cols.map(k=>data[k]),ws,m.id]);
     else result=await q("INSERT INTO "+table+"(id,"+cols.join(',')+") VALUES($1,"+cols.map((k,i)=>'+(k==='filters'?'::jsonb':'')).join(',')+")",[m.id,...cols.map(k=>data[k])]);
     if(Number(result.rowCount)!==1)throw Error('Route mutation failed');
     await appendPostgresReplicationEventInTransaction(q,eventFor(m),{now:()=>new Date(at)});
    }
   });
  },+(i+1)+(k==='filters'?'::jsonb':'')).join(',')+" WHERE workspace_id=$"+(cols.length+1)+" AND id=$"+(cols.length+2),[...cols.map(k=>data[k]),ws,m.id]);
     else result=await q("INSERT INTO "+table+"(id,"+cols.join(',')+") VALUES($1,"+cols.map((k,i)=>'$+(i+2)+(k==='filters'?'::jsonb':'')).join(',')+")",[m.id,...cols.map(k=>data[k])]);
     if(Number(result.rowCount)!==1)throw Error('Route mutation failed');
     await appendPostgresReplicationEventInTransaction(q,eventFor(m),{now:()=>new Date(at)});
    }
   });
  },+(i+2)+(k==='filters'?'::jsonb':'')).join(',')+")",[m.id,...cols.map(k=>data[k])]);
     if(Number(result.rowCount)!==1)throw Error('Route mutation failed');
     await appendPostgresReplicationEventInTransaction(q,eventFor(m),{now:()=>new Date(at)});
    }
   });
  },+(i+1)+(k==='filters'?'::jsonb':'')).join(',')+" WHERE workspace_id=$"+(cols.length+1)+" AND id=$"+(cols.length+2),[...cols.map(k=>data[k]),ws,m.id]);
     else result=await q("INSERT INTO "+table+"(id,"+cols.join(',')+") VALUES($1,"+cols.map((k,i)=>'$+(i+2)+(k==='filters'?'::jsonb':'')).join(',')+")",[m.id,...cols.map(k=>data[k])]);
     if(Number(result.rowCount)!==1)throw Error('Route mutation failed');
     await appendPostgresReplicationEventInTransaction(q,eventFor(m),{now:()=>new Date(at)});
    }
   });
  },
  async insert(row){const input=validate(row);const id=String(row.id||idFactory());input.created_at=input.created_at||now();input.updated_at=input.updated_at||now();const data=encode(input,d1);const cols=Object.keys(data);const event={authorityEpoch:authority.authorityEpoch,direction:d1?'d1_to_postgres':'postgres_to_d1',idempotencyKey:`route:${id}:${idFactory()}`,entityType:'source_destination_route',entityId:id,operation:'upsert',payload:{id,row:input}};if(d1){const stmt=authority.binding.prepare(`INSERT INTO source_destination_routes(id,${cols.join(',')}) SELECT ?,${cols.map(()=>'?').join(',')} WHERE EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=? AND writes_fenced=0)`).bind(id,...cols.map(k=>data[k]),authority.authorityEpoch);await write(event,stmt);}else await write(event,async q=>{const result=await q(`INSERT INTO ${table}(id,${cols.join(',')}) VALUES($1,${cols.map((_,i)=>`$${i+2}${cols[i]==='filters'?'::jsonb':''}`).join(',')}) RETURNING id`,[id,...cols.map(k=>data[k])]);return result.rows?.[0];});return(await rows(`SELECT ${SELECT} FROM ${table} WHERE id=${d1?'?':'$1'} LIMIT 1`,[id])).map(decode)[0]||null;},
  async update(workspaceId,id,patch){const allowed={};for(const[k,v]of Object.entries(patch||{})){if(!FIELDS.has(k)||['workspace_id','created_at'].includes(k))throw new Error(`Unsupported route update field: ${k}`);allowed[k]=v;}allowed.updated_at=now();const data=encode(allowed,d1);const event={authorityEpoch:authority.authorityEpoch,direction:d1?'d1_to_postgres':'postgres_to_d1',idempotencyKey:`route:${id}:${idFactory()}`,entityType:'source_destination_route',entityId:String(id),operation:'upsert',payload:{workspace_id:String(workspaceId),id:String(id),patch:allowed}};const cols=Object.keys(data);if(d1){const stmt=authority.binding.prepare(`UPDATE source_destination_routes SET ${cols.map(k=>`${k}=?`).join(',')} WHERE workspace_id=? AND id=? AND EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=? AND writes_fenced=0)`).bind(...cols.map(k=>data[k]),String(workspaceId),String(id),authority.authorityEpoch);await write(event,stmt,{guardSql:'EXISTS(SELECT 1 FROM source_destination_routes WHERE workspace_id=? AND id=?)',guardValues:[String(workspaceId),String(id)]});}else await write(event,async q=>{const result=await q(`UPDATE ${table} SET ${cols.map((k,i)=>`${k}=$${i+1}${k==='filters'?'::jsonb':''}`).join(',')} WHERE workspace_id=$${cols.length+1} AND id=$${cols.length+2} RETURNING id`,[...cols.map(k=>data[k]),String(workspaceId),String(id)]);return result.rows?.[0];});return(await rows(`SELECT ${SELECT} FROM ${table} WHERE workspace_id=${d1?'?':'$1'} AND id=${d1?'?':'$2'} LIMIT 1`,[String(workspaceId),String(id)])).map(decode)[0]||null;},
  async delete(workspaceId,id){const event={authorityEpoch:authority.authorityEpoch,direction:d1?'d1_to_postgres':'postgres_to_d1',idempotencyKey:`route-delete:${id}:${idFactory()}`,entityType:'source_destination_route',entityId:String(id),operation:'delete',payload:{workspace_id:String(workspaceId),id:String(id)}};if(d1){const stmt=authority.binding.prepare(`DELETE FROM source_destination_routes WHERE workspace_id=? AND id=? AND EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=? AND writes_fenced=0)`).bind(String(workspaceId),String(id),authority.authorityEpoch);await write(event,stmt,{guardSql:'EXISTS(SELECT 1 FROM source_destination_routes WHERE workspace_id=? AND id=?)',guardValues:[String(workspaceId),String(id)],journalFirst:true});}else await write(event,async q=>{const result=await q(`DELETE FROM ${table} WHERE workspace_id=$1 AND id=$2 RETURNING id`,[String(workspaceId),String(id)]);return result.rows?.[0];});return true;},
 };
}
