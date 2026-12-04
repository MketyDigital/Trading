import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
export const redundant='idx_trading_replication_journal_pending';
export const table='trading_replication_journal';
export const expected=['direction','authority_epoch','sequence'];
export const planSql="EXPLAIN QUERY PLAN SELECT sequence FROM trading_replication_journal WHERE direction='d1_to_postgres' AND authority_epoch=1 AND sequence>0 ORDER BY sequence LIMIT 100";
export function validateIndexPair(list,readIndex){
 const primary=list.filter(x=>x.origin==='pk'&&Number(x.unique)===1&&Number(x.partial)===0);
 if(primary.length!==1||!/^sqlite_autoindex_trading_replication_journal_[0-9]+$/.test(primary[0].name))throw Error('primary key index not confirmed');
 const extra=list.find(x=>x.name===redundant);
 if(extra&&(extra.origin!=='c'||Number(extra.unique)!==0||Number(extra.partial)!==0))throw Error('unexpected redundant index definition');
 function check(rows){
  const keys=rows.filter(x=>Number(x.key)===1).sort((a,b)=>a.seqno-b.seqno);
  if(keys.length!==expected.length||keys.some((x,i)=>x.name!==expected[i]||Number(x.desc)!==0||x.coll!=='BINARY'))throw Error('index key columns/order/collation differ');
 }
 return Promise.resolve(readIndex(primary[0].name)).then(async rows=>{
  check(rows);
  if(extra)check(await readIndex(redundant));
  return {primary:primary[0].name,extra:!!extra};
 });
}
async function main(){
 const config=fs.readFileSync('cloudflare-v2/wrangler.toml','utf8');
 const binding=config.split('[[d1_databases]]')[1]?.split('\n[[')[0]||'';
 const name=binding.match(/^database_name\s*=\s*"([^"]+)"/m)?.[1],id=binding.match(/^database_id\s*=\s*"([^"]+)"/m)?.[1];
 const account=process.env.CLOUDFLARE_ACCOUNT_ID,token=process.env.CLOUDFLARE_API_TOKEN;
 if(name!=='trading-staging'||!/^[-a-f0-9]{36}$/i.test(id||'')||! /^[a-f0-9]{32}$/i.test(account||'')||!token)throw Error('production binding or credentials unavailable');
 const url='https://api.cloudflare.com/client/v4/accounts/'+account+'/d1/database/'+id;
 async function req(path,options={}){
  const response=await fetch(url+path,{...options,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},signal:AbortSignal.timeout(30000)});
  const body=await response.json();
  if(!response.ok||body.success!==true)throw Error('Cloudflare request failed: '+String(body.errors?.[0]?.message||response.status).replace(/[\r\n]/g,' ').slice(0,180));
  return body.result;
 }
 async function q(sql){const result=(await req('/query',{method:'POST',body:JSON.stringify({sql})}))[0];if(!result?.success)throw Error('SQL unsuccessful');return result;}
 const before=(await req('')).file_size;
 const list=async()=> (await q('PRAGMA index_list("trading_replication_journal")')).results;
 const info=async index=>{if(index!==redundant&&!/^sqlite_autoindex_trading_replication_journal_[0-9]+$/.test(index))throw Error('unexpected index');return (await q('PRAGMA index_xinfo("'+index+'")')).results;};
 const control=(await q("SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage_control WHERE singleton_id=1")).results[0];
 if(control?.active_authority!=='d1'||Number(control.authority_epoch)!==1||Number(control.writes_fenced)!==0)throw Error('production D1 authority changed');
 const first=await validateIndexPair(await list(),info);
 console.log('Verified primary-key index and redundant index equivalence: '+JSON.stringify(first));
 console.log('D1 file size before: '+before);
 // One exact DDL statement only, never delete records or change runtime controls.
 // A timeout is ambiguous: do not automatically retry the mutation.
 if(first.extra){const result=await q('DROP INDEX IF EXISTS idx_trading_replication_journal_pending');console.log('Index drop succeeded; reported bytes after: '+result.meta?.size_after);}
 const post=await validateIndexPair(await list(),info);
 if(post.extra||post.primary!==first.primary)throw Error('post-drop index state not confirmed');
 const plan=(await q(planSql)).results;
 if(!plan.some(row=>String(row.detail).includes(post.primary))||plan.some(row=>/SCAN trading_replication_journal|USE TEMP B-TREE/i.test(row.detail)))throw Error('primary-key ordered range lookup not confirmed');
 console.log('Ordered replication lookup uses preserved primary key: '+JSON.stringify(plan));
 const after=(await req('')).file_size;
 console.log('D1 file size after: '+after);
 const current=(await q("SELECT c.last_sequence,COALESCE(p.last_sequence,0) AS applied_sequence FROM trading_replication_counters c LEFT JOIN trading_replication_checkpoints p ON p.direction=c.direction AND p.authority_epoch=c.authority_epoch AND p.consumer='trading-passive-replica-v1' WHERE c.direction='d1_to_postgres' AND c.authority_epoch=1")).results;
 const head=(await q("SELECT sequence,entity_type,operation,created_at FROM trading_replication_journal WHERE direction='d1_to_postgres' AND authority_epoch=1 AND sequence=1")).results;
 console.log('Replication watermarks: '+JSON.stringify(current));
 console.log('First replication event (type only): '+JSON.stringify(head));
 fs.writeFileSync('trading-d1-index-cleanup.json',JSON.stringify({before,after,primary:post.primary,removed:first.extra,plan,current,head},null,2)+'\n');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();
