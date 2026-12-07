import {DIRTY_TABLES} from '../src/persistence/trading_dirty_keys.js';
import {verifyD1StandbyCandidatePage} from '../src/persistence/trading_standby_bootstrap.js';
import {createPostgresTradingDatabase} from '../src/persistence/postgres_database.js';
export default {async fetch(req,env){
 if(req.method!=='POST'||!env.PROBE_TOKEN||req.headers.get('Authorization')!=='Bearer '+env.PROBE_TOKEN)return new Response(null,{status:404});
 let pg;
 try{
  const input=await req.json();
  const index=input?.index,after=input?.after;
  if(!Number.isSafeInteger(index)||index<0||index>=DIRTY_TABLES.length||typeof after!=='string'||after.length>256)return Response.json({ok:false,code:'INVALID_CURSOR'},{status:400});
  pg=await createPostgresTradingDatabase(env.TRADING_PG,{lazy:true});
  const page=await verifyD1StandbyCandidatePage({db:env.DB,postgresDatabase:pg,authorityEpoch:1,table:DIRTY_TABLES[index],after,limit:200});
  return Response.json({ok:true,index,table:DIRTY_TABLES[index],count:page.count,after:page.after,done:page.done,promotionReady:false},{headers:{'Cache-Control':'no-store'}});
 }catch(e){
  const code=String(e?.code||'');
  const msg=String(e?.message||'');
  const reason=msg.includes('pending changes')||msg.includes('changed during candidate')?'PENDING_CHANGES':msg.includes('parity')?'PARITY_MISMATCH':'SAFETY_GATE';
  return Response.json({ok:false,code:/^[0-9A-Z]{5}$/.test(code)?code:reason,promotionReady:false},{headers:{'Cache-Control':'no-store'}});
 }finally{await pg?.close().catch(()=>{});}
}};
