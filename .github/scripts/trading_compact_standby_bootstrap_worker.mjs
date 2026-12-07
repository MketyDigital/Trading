import {createPostgresTradingDatabase} from '../src/persistence/postgres_database.js';
import {runCompactStandbyCycle} from '../src/persistence/trading_compact_standby_runtime.js';
export default {async fetch(req,env){
 if(req.method!=='POST'||!env.PROBE_TOKEN||req.headers.get('Authorization')!=='Bearer '+env.PROBE_TOKEN)return new Response(null,{status:404});
 let pg;
 try{
  const c=await env.DB.prepare('SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage_control WHERE singleton_id=1').first();
  if(c?.active_authority!=='d1'||Number(c.authority_epoch)!==1||Number(c.writes_fenced)!==0)throw Error('Unexpected D1 authority');
  pg=await createPostgresTradingDatabase(env.TRADING_PG,{lazy:true});
  const result=await runCompactStandbyCycle({db:env.DB,postgresDatabase:pg,authorityEpoch:1,maxSteps:30,maxDurationMs:25000});
  return Response.json(result,{headers:{'Cache-Control':'no-store'}});
 }catch(e){const code=String(e?.code||'');return Response.json({ok:false,code:/^[0-9A-Z]{5}$/.test(code)?code:'SAFETY_GATE',promotionReady:false},{headers:{'Cache-Control':'no-store'}});}
 finally{await pg?.close().catch(()=>{});}
}};
