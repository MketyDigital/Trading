import {DIRTY_TABLES,dirtyTableSpec,prepareD1DirtyAcknowledgement,acknowledgePostgresDirty} from './trading_dirty_keys.js';

// Explicit current-state transfer adapters. Do not run against live stores
// until baseline, capture installation and target role gates are verified.
const quote=x=>{if(!/^[a-z_][a-z0-9_]*$/.test(x))throw Error('Invalid column identity');return '"'+x+'"';};
const qualified=t=>'trading_storage.'+quote(t);
const tables=DIRTY_TABLES;
const stable=x=>Array.isArray(x)?'['+x.map(stable).join(',')+']':x&&typeof x==='object'?'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+stable(x[k])).join(',')+'}':JSON.stringify(x);
function assertEpoch(epoch){if(!Number.isSafeInteger(epoch)||epoch<1)throw Error('Invalid standby authority epoch');}
function checkSize(limit){if(!Number.isInteger(limit)||limit<1||limit>50)throw Error('Invalid standby batch size');}
function parseJson(v){return typeof v==='string'?JSON.parse(v):v;}
function decimal(v){
 const m=String(v).match(/^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i);
 if(!m||Math.abs(Number(m[4]||0))>1000)throw Error('Unsupported standby numeric precision');
 const digits=(m[2]+(m[3]||'')).replace(/^0+/,'');if(!digits)return '0';
 const stripped=digits.replace(/0+$/,'');
 return (m[1]==='-'?'-':'')+stripped+'e'+(Number(m[4]||0)-(m[3]||'').length+digits.length-stripped.length);
}
function timestamp(v){
 if(v instanceof Date){if(!Number.isFinite(v.getTime()))throw Error('Invalid standby timestamp');return v.toISOString();}
 let text=String(v).replace(' ','T');if(!/(?:Z|[+-]\d\d(?::?\d\d)?)$/i.test(text))text+='Z';
 text=text.replace(/([+-]\d\d)$/,'$1:00');
 const fraction=text.match(/\.(\d+)/)?.[1]||'';
 const date=new Date(text);if(!Number.isFinite(date.getTime())||fraction.length>6)throw Error('Invalid standby timestamp');
 return date.toISOString().replace(/\.\d{3}Z$/,'.'+fraction.padEnd(6,'0')+'Z').replace(/(\.\d{3})0{3}Z$/,'$1Z');
}
export function pgProjection(cols){return cols.map(c=>c.type.startsWith('timestamp')?quote(c.name)+'::text AS '+quote(c.name):quote(c.name)).join(',');}

function convert(v,type,to){
 if(v===null)return null;
 if(type==='jsonb'||type==='json'){const parsed=to==='postgres'?parseJson(v):v;return JSON.stringify(parsed);}
 if(type==='ARRAY'){const parsed=to==='postgres'?parseJson(v):v;if(!Array.isArray(parsed)||parsed.some(x=>typeof x!=='string'))throw Error('Unsupported standby array');return to==='postgres'?parsed:JSON.stringify(parsed);}
 if(type==='boolean'){if(to==='postgres'){if(![0,1,false,true].includes(v))throw Error('Invalid standby boolean');return Boolean(v);}if(typeof v!=='boolean')throw Error('Invalid PostgreSQL boolean');return Number(v);}
 if(type==='timestamp with time zone'||type==='timestamp without time zone'){return timestamp(v);}
 if(['smallint','integer','bigint','numeric','real','double precision'].includes(type)){
  if(typeof v!=='number'&&typeof v!=='string')throw Error('Invalid standby numeric');
  if(type==='numeric'){decimal(v);return String(v);}
  if(!Number.isFinite(Number(v)))throw Error('Invalid standby numeric');
  // Reject integers outside the JS safe domain; never silently truncate IDs.
  if(['smallint','integer','bigint'].includes(type)&&!Number.isSafeInteger(Number(v)))throw Error('Unsafe standby integer');
  return to==='postgres'?v:Number(v);
 }
 if(!['text','uuid','character varying','character','date'].includes(type)||typeof v!=='string')throw Error('Unsupported standby column type');
 return v;
}
export async function loadStandbyDefinitions(query){
 const names=tables.map(t=>dirtyTableSpec(t).target);
 const result=await query("SELECT table_name,column_name,data_type FROM information_schema.columns WHERE table_schema='trading_storage' AND table_name=ANY($1::text[]) ORDER BY table_name,ordinal_position",[names]);
 const defs={};
 for(const t of tables){const spec=dirtyTableSpec(t),columns=result.rows.filter(r=>r.table_name===spec.target).map(r=>({name:r.column_name,type:r.data_type}));if(!columns.length||!columns.some(c=>c.name===spec.key))throw Error('Standby schema scope incomplete: '+t);defs[t]=columns;}
 return defs;
}
export function standbyRowStatement({table,row,key,definitions,target}){
 const spec=dirtyTableSpec(table),cols=definitions[table];
 if(!['d1','postgres'].includes(target)||!Array.isArray(cols)||!cols.length||typeof key!=='string'||!key)throw Error('Invalid standby transfer row');
 const name=target==='postgres'?qualified(spec.target):quote(spec.source);
 const placeholder=i=>target==='postgres'?'$'+(i+1):'?';
 if(row===null)return {sql:'DELETE FROM '+name+' WHERE '+quote(spec.key)+'='+placeholder(0),values:[key]};
 if(Object.keys(row).length!==cols.length||cols.some(c=>!Object.hasOwn(row,c.name))||String(row[spec.key])!==key)throw Error('Standby row schema/identity mismatch: '+table);
 const fields=cols.map(c=>quote(c.name));
 const values=cols.map(c=>convert(row[c.name],c.type,target));
 const updates=cols.filter(c=>c.name!==spec.key).map(c=>quote(c.name)+'=excluded.'+quote(c.name));
 return {sql:'INSERT INTO '+name+' ('+fields.join(',')+') VALUES ('+values.map((_,i)=>placeholder(i)).join(',')+') ON CONFLICT ('+quote(spec.key)+') '+(updates.length?'DO UPDATE SET '+updates.join(','):'DO NOTHING'),values};
}
export function assertStandbyParityRow(table,a,b,definitions){
 if(a===null||b===null){if(a!==b)throw Error('Standby row presence mismatch: '+table);return;}
 const cols=definitions[table];
 const canonical=(row,kind)=>Object.fromEntries(cols.map(c=>{if(!Object.hasOwn(row,c.name))throw Error('Standby column missing');let v=row[c.name];if(v!==null){if(['jsonb','json','ARRAY'].includes(c.type))v=kind==='d1'?parseJson(v):v;else if(c.type==='boolean')v=Boolean(v);else if(c.type.startsWith('timestamp'))v=timestamp(v);else if(c.type==='numeric')v=decimal(v);else if(['smallint','integer','bigint','real','double precision'].includes(c.type))v=Number(v);}return[c.name,v]}));
 if(stable(canonical(a,'d1'))!==stable(canonical(b,'postgres')))throw Error('Standby row parity mismatch: '+table);
}
async function verifyPg(query,epoch,source){
 const r=(await query('SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage.authority_control WHERE singleton_id=1 FOR UPDATE')).rows[0];
 if(r?.active_authority!==source||Number(r.authority_epoch)!==epoch||r.writes_fenced!==(source==='d1'))throw Error('PostgreSQL standby authority mismatch');
}
async function verifyD1(db,epoch,source){
 const r=await db.prepare('SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage_control WHERE singleton_id=1').first();
 if(r?.active_authority!==source||Number(r.authority_epoch)!==epoch||Number(r.writes_fenced)!==(source==='postgres'?1:0))throw Error('D1 standby authority mismatch');
}
const d1Rows=async(db,sql,args=[])=>{const result=await db.prepare(sql).bind(...args).all();if(result.success===false||!Array.isArray(result.results))throw Error('D1 standby read failed');return result.results;};
// Remove absent child identities before absent parents, THEN upsert existing
// parents before children across pages. Old passive replicas may have different
// PKs for the same natural trade identity. Removing proven source-absent keys
// first avoids a unique-key conflict without deleting any live source record.
const orderSql=kind=>{const cases=tables.map((t,i)=>{const spec=dirtyTableSpec(t);const name=kind==='d1'?quote(spec.source):qualified(spec.target);const key=kind==='d1'?quote(spec.key):quote(spec.key)+'::text';return `WHEN '${t}' THEN CASE WHEN EXISTS(SELECT 1 FROM ${name} WHERE ${key}=k.row_key) THEN ${tables.length+i} ELSE ${tables.length-1-i} END`;});return 'CASE k.table_name '+cases.join(' ')+' ELSE 999 END,k.row_key';};
const ordered=rows=>[...rows].sort((a,b)=>a.row===null&&b.row!==null?-1:a.row!==null&&b.row===null?1:a.row===null?tables.indexOf(b.tableName)-tables.indexOf(a.tableName):tables.indexOf(a.tableName)-tables.indexOf(b.tableName));

// Target PostgreSQL transaction serializes source reads and writes. Read
// current source row AFTER acquiring target lock; never apply a stale page
// captured by a competing consumer. Acknowledgements follow target commit.
export async function syncD1StandbyBatch({db,postgresDatabase,authorityEpoch,limit=25}){
 assertEpoch(authorityEpoch);checkSize(limit);
 const applied=await postgresDatabase.transaction(async query=>{
  await verifyPg(query,authorityEpoch,'d1');await verifyD1(db,authorityEpoch,'d1');
  const keys=await d1Rows(db,'SELECT authority_epoch AS authorityEpoch,table_name AS tableName,row_key AS rowKey,change_token AS changeToken FROM trading_standby_dirty_keys k WHERE authority_epoch=? ORDER BY '+orderSql('d1')+' LIMIT ?',[authorityEpoch,limit]);
  if(!keys.length)return [];
  // Only actual dirty rows require the full transfer schema. Both authority
  // gates and the target transaction lock still run on every idle cycle.
  const definitions=await loadStandbyDefinitions(query);
  // One atomic D1 read batch, then set-based PostgreSQL writes/readbacks.
  // The selected token remains the acknowledgement CAS even if a newer
  // source mutation arrives during the transfer.
  const reads=await db.batch(keys.map(k=>{const spec=dirtyTableSpec(k.tableName);return db.prepare('SELECT * FROM '+quote(spec.source)+' WHERE '+quote(spec.key)+'=?').bind(k.rowKey);}));
  if(!Array.isArray(reads)||reads.length!==keys.length||reads.some(x=>x.success===false||!Array.isArray(x.results)||x.results.length>1))throw Error('D1 standby read batch failed');
  const rows=keys.map((k,i)=>({...k,authorityEpoch,row:reads[i].results[0]??null}));
  const groups=new Map();
  for(const k of ordered(rows)){const id=k.tableName+':'+(k.row===null?'delete':'upsert');if(!groups.has(id))groups.set(id,[]);groups.get(id).push(k);}
  for(const group of groups.values()){
   const table=group[0].tableName,spec=dirtyTableSpec(table),cols=definitions[table],target=qualified(spec.target),key=quote(spec.key);
   const placeholders=group.map((_,i)=>'$'+(i+1));
   if(group[0].row===null)await query('DELETE FROM '+target+' WHERE '+key+' IN ('+placeholders.join(',')+')',group.map(k=>k.rowKey));
   else{
    const values=group.flatMap(k=>standbyRowStatement({table,row:k.row,key:k.rowKey,definitions,target:'postgres'}).values);
    const fields=cols.map(c=>quote(c.name));
    const tuples=group.map((_,i)=>'('+cols.map((_,j)=>'$'+(i*cols.length+j+1)).join(',')+')');
    const updates=cols.filter(c=>c.name!==spec.key).map(c=>quote(c.name)+'=excluded.'+quote(c.name));
    await query('INSERT INTO '+target+' ('+fields.join(',')+') VALUES '+tuples.join(',')+' ON CONFLICT ('+key+') '+(updates.length?'DO UPDATE SET '+updates.join(','):'DO NOTHING'),values);
   }
  }
  for(const table of new Set(rows.map(k=>k.tableName))){
   const spec=dirtyTableSpec(table),expected=rows.filter(k=>k.tableName===table),placeholders=expected.map((_,i)=>'$'+(i+1));
   const readback=(await query('SELECT '+pgProjection(definitions[table])+' FROM '+qualified(spec.target)+' WHERE '+quote(spec.key)+' IN ('+placeholders.join(',')+')',expected.map(k=>k.rowKey))).rows;
   const actual=new Map(readback.map(row=>[String(row[spec.key]),row]));
   for(const k of expected)assertStandbyParityRow(table,k.row,actual.get(k.rowKey)??null,definitions);
  }
  await verifyD1(db,authorityEpoch,'d1');return rows;
 });
 let acknowledged=0;
 if(applied.length){const results=await db.batch(applied.map(k=>prepareD1DirtyAcknowledgement(db,k)));acknowledged=results.reduce((n,r)=>n+Number(r.meta?.changes||0),0);}
 return {selected:applied.length,acknowledged};
}

// PostgreSQL source transaction serializes the reverse consumer. D1's
// atomic batch is guarded inside each statement; no target writes when fenced
// for a different authority or epoch. No promotion is performed here.
export async function syncPostgresStandbyBatch({db,postgresDatabase,authorityEpoch,limit=25}){
 assertEpoch(authorityEpoch);checkSize(limit);
 return postgresDatabase.transaction(async query=>{
  await verifyPg(query,authorityEpoch,'postgres');await verifyD1(db,authorityEpoch,'postgres');
  const keys=(await query('SELECT authority_epoch::integer AS "authorityEpoch",table_name AS "tableName",row_key AS "rowKey",change_token AS "changeToken" FROM trading_storage.standby_dirty_keys k WHERE authority_epoch=$1 ORDER BY '+orderSql('postgres')+' LIMIT $2',[authorityEpoch,limit])).rows;
  if(!keys.length)return {selected:0,acknowledged:0};
  const definitions=await loadStandbyDefinitions(query);
  const rows=[];
  for(const k of keys){const spec=dirtyTableSpec(k.tableName);const row=(await query('SELECT '+pgProjection(definitions[k.tableName])+' FROM '+qualified(spec.target)+' WHERE '+quote(spec.key)+'=$1',[k.rowKey])).rows[0]??null;rows.push({...k,row});}
  // CHECK violation rolls back the entire atomic batch on a mismatched
  // epoch. The guard is checked in the transaction, not just before it.
  const guard=db.prepare("INSERT INTO trading_standby_apply_guard(id) SELECT CASE WHEN EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='postgres' AND authority_epoch=? AND writes_fenced=1) THEN 1 ELSE 0 END ON CONFLICT(id) DO NOTHING").bind(authorityEpoch);
  const statements=[guard];
  for(const k of ordered(rows)){const st=standbyRowStatement({table:k.tableName,row:k.row,key:k.rowKey,definitions,target:'d1'});statements.push(db.prepare(st.sql).bind(...st.values));}
  const readbackOffset=statements.length;
  for(const k of rows){const spec=dirtyTableSpec(k.tableName);statements.push(db.prepare('SELECT * FROM '+quote(spec.source)+' WHERE '+quote(spec.key)+'=?').bind(k.rowKey));}
  const results=await db.batch(statements);
  if(!Array.isArray(results)||results.length!==statements.length||results.some(r=>r.success===false))throw Error('D1 standby batch failed');
  for(let i=0;i<rows.length;i++){const r=results[readbackOffset+i];if(!Array.isArray(r.results)||r.results.length>1)throw Error('D1 standby readback failed');assertStandbyParityRow(rows[i].tableName,r.results[0]??null,rows[i].row,definitions);}
  let acknowledged=0;
  for(const k of rows)if(await acknowledgePostgresDirty(query,k))acknowledged++;
  return {selected:rows.length,acknowledged};
 });
}

// Seed both source and target-only identities, without copying payloads or
// deleting target rows here. The ordinary guarded consumer will read the
// latest source row (or its absence). New mutations coalesce with this seed.
// Run only after capture installation, before declaring standby parity.
export async function seedD1StandbyTable({db,postgresDatabase,authorityEpoch,table,sourceAfter='',targetAfter='',limit=100}){
 assertEpoch(authorityEpoch);
 if(!Number.isSafeInteger(limit)||limit<1||limit>200)throw Error('Invalid standby baseline page size');
 const spec=dirtyTableSpec(table);
 return postgresDatabase.transaction(async query=>{
  await verifyPg(query,authorityEpoch,'d1');await verifyD1(db,authorityEpoch,'d1');
  const src=await d1Rows(db,'SELECT '+quote(spec.key)+' AS key FROM '+quote(spec.source)+' WHERE '+quote(spec.key)+'>? ORDER BY '+quote(spec.key)+' LIMIT ?',[sourceAfter,limit]);
  // UUID columns cannot compare to the empty string; use text keyset order.
  const dst=(await query('SELECT '+quote(spec.key)+'::text AS key FROM '+qualified(spec.target)+' WHERE '+quote(spec.key)+'::text>$1 ORDER BY '+quote(spec.key)+'::text LIMIT $2',[targetAfter,limit])).rows;
  const keys=[...new Set([...src,...dst].map(r=>String(r.key)))];
  if(keys.length){
   // DO NOTHING preserves a newer captured token. Seeding never overwrites
   // a pending mutation or pretends target data is already synchronized.
   const sql="INSERT INTO trading_standby_dirty_keys(authority_epoch,table_name,row_key,change_token) SELECT ?,?,?,lower(hex(randomblob(16))) WHERE EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=? AND writes_fenced=0) ON CONFLICT(authority_epoch,table_name,row_key) DO NOTHING";
   for(let offset=0;offset<keys.length;offset+=50){const results=await db.batch(keys.slice(offset,offset+50).map(key=>db.prepare(sql).bind(authorityEpoch,table,key,authorityEpoch)));if(results.some(r=>r.success===false))throw Error('Baseline seed failed');}
  }
  await verifyD1(db,authorityEpoch,'d1');
  return {sourceAfter:src.at(-1)?.key??sourceAfter,targetAfter:dst.at(-1)?.key??targetAfter,sourceDone:src.length<limit,targetDone:dst.length<limit,selected:keys.length};
 });
}

// Read-only keyed parity page. The caller must first drain ingress and
// consumers and prove no concurrent writers before treating complete pages
// as promotion evidence. No raw rows or credentials are returned.
export async function verifyD1StandbyParityPage({db,postgresDatabase,authorityEpoch,table,after='',limit=100}){
 assertEpoch(authorityEpoch);if(!Number.isSafeInteger(limit)||limit<1||limit>200)throw Error('Invalid parity page size');
 const spec=dirtyTableSpec(table);
 return postgresDatabase.transaction(async query=>{
  await verifyPg(query,authorityEpoch,'d1');await verifyD1(db,authorityEpoch,'d1');
  const definitions=await loadStandbyDefinitions(query);
  const src=await d1Rows(db,'SELECT * FROM '+quote(spec.source)+' WHERE '+quote(spec.key)+'>? ORDER BY '+quote(spec.key)+' LIMIT ?',[after,limit]);
  const dst=(await query('SELECT '+pgProjection(definitions[table])+' FROM '+qualified(spec.target)+' WHERE '+quote(spec.key)+'::text>$1 ORDER BY '+quote(spec.key)+'::text LIMIT $2',[after,limit])).rows;
  if(src.length!==dst.length)throw Error('Standby parity row count mismatch: '+table);
  for(let i=0;i<src.length;i++)assertStandbyParityRow(table,src[i],dst[i],definitions);
  return {count:src.length,after:src.at(-1)?.[spec.key]??after,done:src.length<limit};
 });
}
