// Reserve before any R2 operation; failed or interrupted attempts consume budget.
// At most 50 batch attempts (100 total PUT/GET operations) per UTC day.
// No automatic scheduling, bucket scanning, or domain record deletion.
export function createArchiveMetadata(db,{now=()=>new Date()}={}){
 if(!db?.prepare)throw Error('Archive metadata requires D1');
 return {
 async find(key){
  const row=await db.prepare('SELECT manifest_json FROM trading_archive_manifests WHERE object_key=?').bind(key).first();
  return row?JSON.parse(row.manifest_json):null;
 },
 async reserve(){
  const day=now().toISOString().slice(0,10);
  const r=await db.prepare(`INSERT INTO trading_archive_daily_budget(utc_day,attempts) VALUES(?,1)
   ON CONFLICT(utc_day) DO UPDATE SET attempts=attempts+1 WHERE attempts<50`).bind(day).run();
  return Number(r?.meta?.changes)===1;
 },
 async recordVerified(m){
  if(m?.verified!==true||!Number.isSafeInteger(m.epoch)||!Number.isSafeInteger(m.first)||!Number.isSafeInteger(m.last)||m.first<1||m.last<m.first)throw Error('Invalid verified archive manifest');
  const r=await db.prepare(`INSERT INTO trading_archive_manifests(object_key,authority_epoch,first_sequence,last_sequence,manifest_json,verified_at)
   SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=? AND writes_fenced=0)
   AND EXISTS(SELECT 1 FROM trading_replication_checkpoints WHERE consumer='trading-passive-replica-v1' AND direction='d1_to_postgres' AND authority_epoch=? AND last_sequence>=?)
   ON CONFLICT(object_key) DO NOTHING`).bind(m.key,m.epoch,m.first,m.last,JSON.stringify(m),now().toISOString(),m.epoch,m.epoch,m.last).run();
  if(Number(r?.meta?.changes)===1)return;
  const existing=await this.find(m.key);
  if(!existing||Object.entries(m).some(([k,v])=>existing[k]!==v))throw Error('Archive manifest rejected by authority or checkpoint fence');
 }
 };
}
