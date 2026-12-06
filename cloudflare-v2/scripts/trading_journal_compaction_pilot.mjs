import fs from 'node:fs';
import { compactReplicationPayloadJson,decodeReplicationPayloadJson } from '../src/persistence/replication_payload_codec.js';
const {CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:token}=process.env;
const config=fs.readFileSync('cloudflare-v2/wrangler.toml','utf8');
const binding=config.split('[[d1_databases]]')[1]?.split('\n[[')[0]||'';
const name=binding.match(/^database_name\s*=\s*"([^"]+)"/m)?.[1],id=binding.match(/^database_id\s*=\s*"([^"]+)"/m)?.[1];
if(name!=='trading-staging'||!/^[-a-f0-9]{36}$/i.test(id||'')||! /^[a-f0-9]{32}$/i.test(account||'')||!token)throw Error('production binding or credentials unavailable');
const url='https://api.cloudflare.com/client/v4/accounts/'+account+'/d1/database/'+id;
// Fixed bounded range, no arbitrary SQL or user-supplied row identities.
// Pilot never removes rows, alters sequence identities or writes domain tables.
const apply=process.env.TRADING_JOURNAL_COMPACTION_MODE==='apply';
async function request(path,body){
 const response=await fetch(url+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(30000)});
 const data=await response.json().catch(()=>null);
 if(!response.ok||data?.success!==true)throw Error('D1 request failed (HTTP '+response.status+'); no automatic mutation retry');
 return data.result;
}
async function query(sql,params=[]){const result=(await request('/query',{sql,params:params.map(String)}))[0];if(!result?.success)throw Error('D1 statement failed');return result;}
const control=(await query('SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage_control WHERE singleton_id=1')).results[0];
if(control?.active_authority!=='d1'||Number(control.authority_epoch)!==1||Number(control.writes_fenced)!==0)throw Error('authority changed');
const checkpoint=Number((await query("SELECT last_sequence FROM trading_replication_checkpoints WHERE consumer='trading-passive-replica-v1' AND direction='d1_to_postgres' AND authority_epoch=1")).results[0]?.last_sequence||0);
if(apply&&checkpoint<1000)throw Error('Pilot range is not fully acknowledged');
const before=(await request('')).file_size;
const report={mode:apply?'apply':'preview',before,checkpoint,first:1,last:1000,examined:0,eligible:0,verified:0,originalBytes:0,compactBytes:0,skippedLarge:0};
let cursor=0;
while(cursor<report.last){
 const page=(await query("SELECT sequence,CASE WHEN LENGTH(CAST(payload_json AS BLOB))<=65536 THEN payload_json ELSE NULL END AS payload_json FROM trading_replication_journal WHERE direction='d1_to_postgres' AND authority_epoch=1 AND sequence>? AND sequence<=? ORDER BY sequence LIMIT 25",[cursor,report.last])).results;
 if(!page.length)break;
 const updates=[];
 for(const row of page){
  if(Number(row.sequence)!==cursor+1)throw Error('unexpected pilot sequence gap');
  cursor=Number(row.sequence);report.examined++;
  if(typeof row.payload_json!=='string'){report.skippedLarge++;continue;}
  const compact=compactReplicationPayloadJson(row.payload_json);
  if(compact===row.payload_json)continue;
  if(decodeReplicationPayloadJson(compact)!==row.payload_json)throw Error('round-trip failed');
  report.eligible++;report.originalBytes+=Buffer.byteLength(row.payload_json);report.compactBytes+=Buffer.byteLength(compact);
  updates.push({sequence:cursor,original:row.payload_json,compact});
 }
 if(!apply||!updates.length)continue;
 const sql="UPDATE trading_replication_journal SET payload_json=? WHERE direction='d1_to_postgres' AND authority_epoch=1 AND sequence=? AND payload_json=? AND EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=1 AND writes_fenced=0) AND EXISTS(SELECT 1 FROM trading_replication_checkpoints WHERE consumer='trading-passive-replica-v1' AND direction='d1_to_postgres' AND authority_epoch=1 AND last_sequence>=1000)";
 const result=await request('/query',{batch:updates.map(row=>({sql,params:[row.compact,String(row.sequence),row.original]}))});
 if(!Array.isArray(result)||result.length!==updates.length||result.some(x=>!x.success||Number(x.meta?.changes)!==1))throw Error('compaction compare-and-swap not confirmed; inspect before retry');
 const readback=(await query("SELECT sequence,payload_json FROM trading_replication_journal WHERE direction='d1_to_postgres' AND authority_epoch=1 AND sequence IN ("+updates.map(()=>'?').join(',')+")",updates.map(x=>x.sequence))).results;
 const found=new Map(readback.map(x=>[Number(x.sequence),x.payload_json]));
 for(const row of updates){if(found.get(row.sequence)!==row.compact||decodeReplicationPayloadJson(found.get(row.sequence))!==row.original)throw Error('persisted compaction verification failed');report.verified++;}
}
if(report.examined!==1000)throw Error('incomplete pilot range');
report.logicalBytesSaved=report.originalBytes-report.compactBytes;
report.after=(await request('')).file_size;
console.log('Bounded replication payload compaction (aggregate only): '+JSON.stringify(report));
fs.writeFileSync('trading-journal-compaction.json',JSON.stringify(report,null,2)+'\n');
