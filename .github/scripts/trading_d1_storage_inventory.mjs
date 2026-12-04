import fs from 'node:fs';
const config=fs.readFileSync('cloudflare-v2/wrangler.toml','utf8');
const binding=config.split('[[d1_databases]]')[1]?.split('\n[[')[0]||'';
const name=binding.match(/^database_name\s*=\s*"([^"]+)"/m)?.[1];
const id=binding.match(/^database_id\s*=\s*"([^"]+)"/m)?.[1];
const account=process.env.CLOUDFLARE_ACCOUNT_ID,token=process.env.CLOUDFLARE_API_TOKEN;
if(name!=='trading-staging'||!/^[-a-f0-9]{36}$/i.test(id||'')||!/^\w{32}$/.test(account||'')||!token)throw Error('production Trading D1 binding or credentials unavailable');
const url='https://api.cloudflare.com/client/v4/accounts/'+account+'/d1/database/'+id;
async function request(path,options={}){
 const response=await fetch(url+path,{...options,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},signal:AbortSignal.timeout(30000)});
 const body=await response.json();
 if(!response.ok||body.success!==true)throw Error('Cloudflare query unavailable: '+String(body.errors?.[0]?.message||response.status).replace(/[\r\n]/g,' ').slice(0,200));
 return body.result;
}
const report={generatedAt:new Date().toISOString(),database:name,sections:{}};
async function query(label,sql){
 if(!/^\s*SELECT\b/i.test(sql)||/;|--|\/\*/.test(sql))throw Error('fixed read-only SELECT required');
 try{
  const result=(await request('/query',{method:'POST',body:JSON.stringify({sql})}))[0];
  if(!result?.success||result.meta?.changed_db||Number(result.meta?.rows_written||0)>0)throw Error('read-only result not confirmed');
  const section={ok:true,rows:result.results,rowsRead:result.meta?.rows_read};
  report.sections[label]=section;
  console.log(label+': '+JSON.stringify(section));
 }catch(e){report.sections[label]={ok:false,error:String(e.message).slice(0,200)};console.log(label+': unavailable');}
}
try{
 const info=await request('');report.fileSize=info.file_size??null;console.log('D1 file bytes: '+report.fileSize);
}catch(e){report.fileSize=null;console.log('D1 file size unavailable');}
// dbstat is optional on managed SQLite. It reports physical table/index
// pages if supported; absence is explicit, never represented as zero.
await query('physical_pages','SELECT name, SUM(pgsize) AS bytes, SUM(unused) AS unused_bytes FROM dbstat GROUP BY name ORDER BY bytes DESC LIMIT 100');
await query('schema','SELECT name,tbl_name,type FROM sqlite_schema WHERE type IN (\'table\',\'index\') AND name NOT LIKE \'sqlite_%\' ORDER BY type,name');
await query('authority','SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage_control WHERE singleton_id=1');
await query('replication_watermarks','SELECT c.direction,c.authority_epoch,c.last_sequence,COALESCE(p.last_sequence,0) AS applied_sequence,h.last_error_code,h.last_success_at FROM trading_replication_counters c LEFT JOIN trading_replication_checkpoints p ON p.direction=c.direction AND p.authority_epoch=c.authority_epoch AND p.consumer=\'trading-passive-replica-v1\' LEFT JOIN trading_replication_health h ON h.direction=c.direction AND h.authority_epoch=c.authority_epoch AND h.consumer=\'trading-passive-replica-v1\'');
await query('replication_quarantine','SELECT direction,authority_epoch,COUNT(*) AS count,MIN(sequence) AS first_sequence FROM trading_replication_quarantine GROUP BY direction,authority_epoch');
await query('replication_volume','SELECT direction,authority_epoch,COUNT(*) AS count,MIN(sequence) AS min_sequence,MAX(sequence) AS max_sequence FROM trading_replication_journal GROUP BY direction,authority_epoch');
const samples=[
 ['replication_recent','trading_replication_journal','entity_type','payload_json','created_at'],
 ['replication_oldest','trading_replication_journal','entity_type','payload_json','created_at'],
 ['operations','operation_journal','stage','details','observed_at'],
 ['events','trading_events','processing_status',"COALESCE(raw_text,'')||structured_payload||thread||metadata||COALESCE(canonical_intent,'')",'received_at'],
 ['revisions','trading_event_revisions','processing_status',"COALESCE(raw_text,'')||structured_payload||thread||metadata||COALESCE(canonical_intent,'')",'received_at'],
 ['deliveries','destination_deliveries','status',"COALESCE(request_payload,'')||COALESCE(response_payload,'')",'created_at'],
 ['legacy_signals','signal_logs','status',"COALESCE(raw_text,'')",'created_at'],
];
for(const [label,table,group,expression,time] of samples){
 // Bound expensive payload inspection to 1,000 rows in rowid order.
 // Counts and byte totals below refer only to this sample.
 await query(label,`SELECT category,COUNT(*) AS sample_count,SUM(bytes) AS sample_bytes,MAX(bytes) AS largest_bytes,MIN(ts) AS oldest,MAX(ts) AS newest FROM (SELECT ${group} AS category,LENGTH(CAST((${expression}) AS BLOB)) AS bytes,${time} AS ts FROM ${table} ORDER BY rowid ${label==='replication_oldest'?'ASC':'DESC'} LIMIT 1000) GROUP BY category ORDER BY sample_bytes DESC`);
}
await query('domain_counts','SELECT (SELECT COUNT(*) FROM position_groups) AS groups,(SELECT COUNT(*) FROM position_legs) AS legs,(SELECT COUNT(*) FROM trading_events) AS events,(SELECT COUNT(*) FROM trading_event_revisions) AS revisions,(SELECT COUNT(*) FROM destination_deliveries) AS deliveries,(SELECT COUNT(*) FROM operation_journal) AS operations,(SELECT COUNT(*) FROM signal_logs) AS legacy_signals');
await query('leg_status','SELECT status,COUNT(*) AS count FROM position_legs GROUP BY status');
await query('oauth_expiry','SELECT COUNT(*) AS states,SUM(CASE WHEN datetime(expires_at)<CURRENT_TIMESTAMP THEN 1 ELSE 0 END) AS expired FROM trading_ctrader_oauth_states');
fs.writeFileSync('trading-d1-storage-inventory.json',JSON.stringify(report,null,2)+'\n');
