import {DIRTY_TABLES,d1DirtyCaptureDDL} from './trading_dirty_keys.js';
import {seedD1StandbyTable,syncD1StandbyBatch,verifyD1StandbyParityPage} from './trading_standby_transfer.js';
// One control record per epoch, not a history of bootstrap runs. Baseline
// steps never promote authority; completion still requires final drain proof.
const META='trading_standby_bootstrap';
const integer=(x,min,max)=>Number.isSafeInteger(x)&&x>=min&&x<=max;
const requireEpoch=x=>{if(!integer(x,1,Number.MAX_SAFE_INTEGER))throw Error('Invalid bootstrap epoch');};
async function sourceControl(db,epoch){
 const r=await db.prepare('SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage_control WHERE singleton_id=1').first();
 if(r?.active_authority!=='d1'||Number(r.authority_epoch)!==epoch||Number(r.writes_fenced)!==0)throw Error('D1 bootstrap requires unfenced primary');
}
export async function installD1StandbyCapture({db,authorityEpoch}){
 requireEpoch(authorityEpoch);await sourceControl(db,authorityEpoch);
 const ddl=d1DirtyCaptureDDL();
 // A single D1 batch is atomic; no partial trigger set can silently miss writes.
 const results=await db.batch([...ddl, `CREATE TABLE IF NOT EXISTS ${META}(authority_epoch INTEGER PRIMARY KEY,table_index INTEGER NOT NULL DEFAULT 0,source_after TEXT NOT NULL DEFAULT '',target_after TEXT NOT NULL DEFAULT '',phase TEXT NOT NULL CHECK(phase IN ('seed','drain','candidate')),version INTEGER NOT NULL DEFAULT 0)`].map(sql=>db.prepare(sql)));
 if(!Array.isArray(results)||results.some(x=>x.success===false))throw Error('Standby capture installation failed');
 await db.prepare(`INSERT INTO ${META}(authority_epoch,phase) SELECT ?,'seed' WHERE EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=? AND writes_fenced=0) ON CONFLICT(authority_epoch) DO NOTHING`).bind(authorityEpoch,authorityEpoch).run();
 await sourceControl(db,authorityEpoch);
 return {installed:true,tables:DIRTY_TABLES.length};
}
export async function runD1StandbyBootstrapStep({db,postgresDatabase,authorityEpoch}){
 requireEpoch(authorityEpoch);await sourceControl(db,authorityEpoch);
 const state=await db.prepare(`SELECT * FROM ${META} WHERE authority_epoch=?`).bind(authorityEpoch).first();
 if(!state||!integer(Number(state.table_index),0,DIRTY_TABLES.length)||!integer(Number(state.version),0,Number.MAX_SAFE_INTEGER-1))throw Error('Standby bootstrap not installed');
 const index=Number(state.table_index),version=Number(state.version);
 const save=async(next)=>{
  const r=await db.prepare(`UPDATE ${META} SET table_index=?,source_after=?,target_after=?,phase=?,version=version+1 WHERE authority_epoch=? AND version=? AND EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=? AND writes_fenced=0)`).bind(next.index,next.sourceAfter,next.targetAfter,next.phase,authorityEpoch,version,authorityEpoch).run();
  return Number(r.meta?.changes||0)===1;
 };
 if(state.phase==='seed'){
  if(index>=DIRTY_TABLES.length){await save({index,sourceAfter:'',targetAfter:'',phase:'drain'});return {phase:'drain',promotionReady:false};}
  const page=await seedD1StandbyTable({db,postgresDatabase,authorityEpoch,table:DIRTY_TABLES[index],sourceAfter:state.source_after,targetAfter:state.target_after});
  const done=page.sourceDone&&page.targetDone;
  const advanced=await save({index:index+Number(done),sourceAfter:done?'':page.sourceAfter,targetAfter:done?'':page.targetAfter,phase:index+Number(done)===DIRTY_TABLES.length?'drain':'seed'});
  return {phase:'seed',table:DIRTY_TABLES[index],selected:page.selected,advanced,promotionReady:false};
 }
 if(!['drain','candidate'].includes(state.phase))throw Error('Invalid standby bootstrap phase');
 const batch=await syncD1StandbyBatch({db,postgresDatabase,authorityEpoch,limit:50});
 // An empty queue is a candidate baseline, not a guarantee of parity.
 if(state.phase==='drain'&&batch.selected===0)await save({index,sourceAfter:'',targetAfter:'',phase:'candidate'});
 return {phase:state.phase,...batch,promotionReady:false};
}
export async function verifyD1StandbyCandidatePage({db,postgresDatabase,authorityEpoch,table,after='',limit=100}){
 requireEpoch(authorityEpoch);
 const state=await db.prepare(`SELECT phase FROM ${META} WHERE authority_epoch=?`).bind(authorityEpoch).first();
 if(state?.phase!=='candidate')throw Error('Standby baseline has not drained');
 const pending=await db.prepare('SELECT 1 AS pending FROM trading_standby_dirty_keys WHERE authority_epoch=? LIMIT 1').bind(authorityEpoch).first();
 if(pending)throw Error('Standby pending changes must drain before candidate parity');
 const page=await verifyD1StandbyParityPage({db,postgresDatabase,authorityEpoch,table,after,limit});
 const pendingAfter=await db.prepare('SELECT 1 AS pending FROM trading_standby_dirty_keys WHERE authority_epoch=? LIMIT 1').bind(authorityEpoch).first();
 if(pendingAfter)throw Error('Standby changed during candidate parity page');
 return {...page,promotionReady:false};
}
