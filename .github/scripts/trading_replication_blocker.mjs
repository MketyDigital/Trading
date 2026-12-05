import fs from 'node:fs';
const config=fs.readFileSync('cloudflare-v2/wrangler.toml','utf8');
const binding=config.split('[[d1_databases]]')[1]?.split('\n[[')[0]||'';
const name=binding.match(/^database_name\s*=\s*"([^"]+)"/m)?.[1];
const id=binding.match(/^database_id\s*=\s*"([^"]+)"/m)?.[1];
const account=process.env.CLOUDFLARE_ACCOUNT_ID,token=process.env.CLOUDFLARE_API_TOKEN;
if(name!=='trading-staging'||!/^[-a-f0-9]{36}$/i.test(id||'')||! /^[a-f0-9]{32}$/i.test(account||'')||!token)throw Error('production binding or credentials unavailable');
const url='https://api.cloudflare.com/client/v4/accounts/'+account+'/d1/database/'+id+'/query';
async function q(sql){
 if(!/^SELECT\b/.test(sql)||/;|--|\/\*/.test(sql))throw Error('read-only SQL required');
 const response=await fetch(url,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({sql}),signal:AbortSignal.timeout(20000)});
 const body=await response.json(),r=body.result?.[0];
 if(!response.ok||body.success!==true||!r?.success||r.meta?.changed_db||Number(r.meta?.rows_written||0)>0)throw Error('read-only query failed');
 return r.results;
}
const sql="SELECT c.last_sequence AS source_sequence,COALESCE(p.last_sequence,0) AS applied_sequence,h.last_error_code,h.last_success_at,q.entity_type AS blocked_entity,q.sequence AS blocked_sequence,q.error_code AS quarantine_error,q.last_seen_at FROM trading_replication_counters c LEFT JOIN trading_replication_checkpoints p ON p.direction=c.direction AND p.authority_epoch=c.authority_epoch AND p.consumer='trading-passive-replica-v1' LEFT JOIN trading_replication_health h ON h.direction=c.direction AND h.authority_epoch=c.authority_epoch AND h.consumer='trading-passive-replica-v1' LEFT JOIN trading_replication_quarantine q ON q.direction=c.direction AND q.authority_epoch=c.authority_epoch AND q.consumer='trading-passive-replica-v1' AND q.sequence=COALESCE(p.last_sequence,0)+1 WHERE c.direction='d1_to_postgres' AND c.authority_epoch=1";
let row=null;
for(let i=0;i<7;i++){
 row=(await q(sql))[0];if(!row)throw Error('replication source sequence unavailable');
 if(Number(row.applied_sequence)>0||row.quarantine_error&&!['REPLICATION_APPLY_FAILED','PG_SQLSTATE_08006'].includes(row.quarantine_error))break;
 if(i<6)await new Promise(resolve=>setTimeout(resolve,15000));
}
console.log('Replication diagnostic (no IDs or payload): '+JSON.stringify(row));
if(Number(row.applied_sequence)===0&&row.quarantine_error==='REPLICATION_APPLY_FAILED')console.log('Failure is still unclassified; do not prune or change checkpoint.');
