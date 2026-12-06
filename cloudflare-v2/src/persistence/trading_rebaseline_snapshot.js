import {createHmac} from 'node:crypto';
import {Buffer} from 'node:buffer';
import {REBASELINE_TABLES,REBASELINE_METADATA,buildRebaselinePreflight} from './trading_rebaseline_scope.js';

const DEFAULT_ROWS=150000,DEFAULT_BYTES=32*1024*1024;
const keyFor=t=>t==='trading_runtime_controls'?'control_key':t==='orphan_signal_recovery_cursors'?'cursor_key':'id';
function stable(v){
 if(v===null||typeof v!=='object')return JSON.stringify(v);
 if(Array.isArray(v))return '['+v.map(stable).join(',')+']';
 return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+stable(v[k])).join(',')+'}';
}
function limit(value,max){if(!Number.isSafeInteger(value)||value<1||value>max)throw Error('Invalid rebaseline capture budget');return value}
export function rebaselineReadPlan({maxRows=DEFAULT_ROWS}={}){
 limit(maxRows,200000);
 return [
  {sql:"SELECT name FROM sqlite_schema WHERE type='table'"},
  {sql:"SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage_control WHERE singleton_id=1"},
  {sql:"SELECT direction,authority_epoch,last_sequence FROM trading_replication_counters WHERE direction='d1_to_postgres' AND authority_epoch=1"},
  {sql:"SELECT consumer,direction,authority_epoch,last_sequence FROM trading_replication_checkpoints WHERE consumer='trading-passive-replica-v1' AND direction='d1_to_postgres' AND authority_epoch=1"},
  ...REBASELINE_TABLES.map(t=>({table:t,sql:'SELECT * FROM "'+t+'" ORDER BY "'+keyFor(t)+'" LIMIT '+(maxRows+1)}))
 ];
}
/** Capture the current-state rows and watermark in one atomic read-only D1
 * batch, not separate paginated requests. Raw rows stay inside the caller.
 * This is a candidate snapshot only, NOT proof of a PostgreSQL recovery point.
 * Fail closed on oversized or malformed captures; no exports or R2. */
export async function captureTradingRebaseline({readAtomicBatch,integrityKey,maxRows=DEFAULT_ROWS,maxBytes=DEFAULT_BYTES}={}){
 if(typeof readAtomicBatch!=='function'||typeof integrityKey!=='string'||integrityKey.length<32)throw Error('Protected atomic capture is required');
 limit(maxRows,200000);limit(maxBytes,40*1024*1024);
 const plan=rebaselineReadPlan({maxRows});
 const results=await readAtomicBatch(plan.map(x=>x.sql));
 if(!Array.isArray(results)||results.length!==plan.length||results.some(x=>x?.success!==true||!Array.isArray(x.results)||x.meta?.changed_db===true||Number(x.meta?.rows_written??0)!==0))throw Error('Atomic read-only D1 capture failed');
 const [schema,control,counter,checkpoint,...domain]=results.map(x=>x.results);
 if(control.length!==1||counter.length!==1||checkpoint.length!==1)throw Error('Incomplete baseline metadata');
 const tables=schema.map(x=>x.name),counts={},rowsByTable={},manifest=[];
 let rowCount=0,bytes=0;
 for(let i=0;i<REBASELINE_TABLES.length;i++){
  const t=REBASELINE_TABLES[i],rows=domain[i],key=keyFor(t),seen=new Set();
  rowCount+=rows.length;if(rowCount>maxRows)throw Error('Current-state capture exceeds row budget');
  const digest=createHmac('sha256',integrityKey);digest.update(t+'\n');
  for(const row of rows){
   if(!row||typeof row!=='object'||Array.isArray(row)||typeof row[key]!=='string'||!row[key].trim()||seen.has(row[key]))throw Error('Invalid current-state row identity');
   seen.add(row[key]);
   if(Object.hasOwn(row,'api_key')||Object.hasOwn(row,'tg_bot_token'))throw Error('Unexpected plaintext credential column');
   const canonical=stable(row)+'\n';bytes+=Buffer.byteLength(canonical);
   if(bytes>maxBytes)throw Error('Current-state capture exceeds byte budget');
   digest.update(canonical);
  }
  counts[t]=rows.length;rowsByTable[t]=rows;
  manifest.push({name:t,primaryKeys:[key],count:rows.length,digest:digest.digest('hex')});
 }
 const preflight=buildRebaselinePreflight({tables,control:control[0],counter:counter[0],checkpoint:checkpoint[0],counts});
 const integrity=createHmac('sha256',integrityKey).update(stable({epoch:preflight.authorityEpoch,sequence:preflight.sourceSequence,manifest})).digest('hex');
 return {rowsByTable,tableManifest:manifest,integrity,authorityEpoch:preflight.authorityEpoch,sourceSequence:preflight.sourceSequence,appliedSequence:preflight.appliedSequence,rowCount,bytes,parityVerified:false,cleanupAuthorized:false};
}
