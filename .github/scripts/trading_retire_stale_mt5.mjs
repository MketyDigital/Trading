// Explicit owner-authorized, one-time state-only retirement. Never contacts brokers.
const {CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:token,RETIRE_APPLY:apply}=process.env;
const scope="destination_type='mt5' AND status='PENDING' AND failure_class IS NULL AND lease_expires_at IS NULL AND next_attempt_at IS NULL AND julianday(created_at)>=julianday('2026-10-19') AND julianday(updated_at)<julianday('2026-11-06')";
const authority="EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=1 AND writes_fenced=0)";
const capture="(SELECT count(*) FROM sqlite_schema WHERE type='trigger' AND name='standby_dirty_destination_deliveries_update')=1";
async function main(){
 if(!/^[a-f0-9]{32}$/i.test(account||'')||!token)throw Error('CONFIGURATION_REQUIRED');
 const base='https://api.cloudflare.com/client/v4/accounts/'+account;
 const id='4f00d59a-3d90-4146-832d-36230d5648bb';
 async function api(path,sql,params=[]){
  const r=await fetch(base+path,{method:sql?'POST':'GET',headers:{Authorization:'Bearer '+token,...(sql?{'Content-Type':'application/json'}:{})},...(sql?{body:JSON.stringify({sql,params})}:{}),redirect:'error',signal:AbortSignal.timeout(30000)});
  const j=await r.json();if(!r.ok||!j.success)throw Error('API_FAILURE');return j.result;
 }
 const settings=await api('/workers/scripts/mkety-copier-engine/settings');
 if(!settings.bindings?.some(x=>x.name==='DB'&&x.type==='d1'&&x.id===id))throw Error('BINDING_MISMATCH');
 const db=await api('/d1/database/'+id);if(db.uuid!==id||db.name!=='trading-staging')throw Error('DATABASE_MISMATCH');
 async function query(sql,params=[]){const x=(await api('/d1/database/'+id+'/query',sql,params))[0];if(!x?.success)throw Error('QUERY_FAILED');return x;}
 const check=async()=> (await query("SELECT (SELECT count(*) FROM destination_deliveries WHERE "+scope+") AS candidates, (SELECT count(*) FROM destination_deliveries WHERE status='PENDING') AS pending, "+authority+" AS authority_ok, "+capture+" AS capture_ok")).results[0];
 const before=await check();console.log(JSON.stringify({stage:'before',...before}));
 if(before.authority_ok!==1||before.capture_ok!==1||before.candidates!==4||before.pending!==4)throw Error('SCOPE_CHANGED');
 if(apply!=='true')return;
 // Preserve delivery identity and payload; record cancellation, not a broker result.
 const sql="UPDATE destination_deliveries SET status='FAILED',failure_class='TERMINAL',error_code='OWNER_RETIRED_STALE_RESERVATION',updated_at=? WHERE "+scope+" AND "+authority+" AND "+capture+" AND (SELECT count(*) FROM destination_deliveries WHERE "+scope+")=4 AND (SELECT count(*) FROM destination_deliveries WHERE status='PENDING')=4";
 const result=await query(sql,[new Date().toISOString()]);
 const after=await check();console.log(JSON.stringify({stage:'after',changes:result.meta?.changes,...after}));
 if(result.meta?.changes!==4||after.candidates!==0||after.pending!==0)throw Error('POSTCHECK_FAILED');
}
main().catch(e=>{console.error(/^[A-Z_]+$/.test(e.message)?e.message:'UNEXPECTED_FAILURE');process.exitCode=1;});
