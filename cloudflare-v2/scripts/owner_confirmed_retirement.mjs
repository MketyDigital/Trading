import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const txt=v=>String(v??'').trim();
const stamp=v=>Date.parse(v);
const fields=['brokerPositionId','brokerOrderId','originatingOrderId'];
const isBefore=(v,at)=>Number.isFinite(stamp(v))&&stamp(v)<=at;
export function buildPlan(rows,plan){
 const snapshotAt=stamp(plan.snapshotAt);
 if(plan.confirmStateOnly!==true||plan.scope!=='owner-confirmed-existing-accounts'||!Number.isFinite(snapshotAt)||snapshotAt>Date.now()
 ||!Number.isSafeInteger(plan.expectedAccounts)||plan.expectedAccounts<1||plan.expectedAccounts>100
 ||!txt(plan.accountId)||!txt(plan.serverName)||!Array.isArray(plan.protectedTickets)||plan.protectedTickets.length!==6)throw Error('INVALID_PRIVATE_PLAN');
 const tickets=new Set(plan.protectedTickets.map(txt));
 if(tickets.size!==6||[...tickets].some(t=>!/^\d{1,24}$/.test(t)))throw Error('INVALID_PROTECTED_TICKETS');
 if(!Array.isArray(rows)||rows.length>5000)throw Error('MANIFEST_LIMIT');
 const accounts=new Set(rows.map(r=>r.tradeAccountId));
 if(accounts.size!==plan.expectedAccounts)throw Error('ACCOUNT_SCOPE_CHANGED');
 const matched=rows.filter(r=>txt(r.accountId)===txt(plan.accountId)&&txt(r.serverName).toLowerCase()===txt(plan.serverName).toLowerCase()&&txt(r.platform).toLowerCase()==='mt5');
 if(new Set(matched.map(r=>r.tradeAccountId)).size!==1)throw Error('PROTECTED_ACCOUNT_NOT_UNIQUE');
 const protectedRows=new Set();
 for(const ticket of tickets){
   const matches=matched.filter(r=>fields.some(f=>txt(r[f])===ticket));
   if(matches.length!==1||!['OPEN','PENDING'].includes(matches[0].status))throw Error('PROTECTED_TICKET_NOT_UNIQUE');
   protectedRows.add(matches[0].rowId);
 }
 if(protectedRows.size!==6)throw Error('PROTECTED_TICKET_OVERLAP');
 const groups=new Map();let protectedCount=0,deferred=0;
 for(const r of rows){
   if(r.previouslyRetired===true||r.previouslyRetired===1)continue;
   if(protectedRows.has(r.rowId)||fields.some(f=>tickets.has(txt(r[f])))){protectedCount++;continue;}
   // No moving age filter. Freeze the owner-confirmed snapshot; later
   // signals, unbound planned rows and changed groups are excluded.
   if(!['OPEN','PENDING'].includes(r.status)||!r.groupId||!r.legId||!r.workspaceId||!r.tradeAccountId
     ||!isBefore(r.groupCreatedAt,snapshotAt)||!isBefore(r.groupUpdatedAt,snapshotAt)||!isBefore(r.legCreatedAt,snapshotAt)
     ||(r.openedAt&&!isBefore(r.openedAt,snapshotAt))||!fields.some(f=>txt(r[f]))||!Number.isFinite(Number(r.lots))
     ||Number(r.lots)<0){deferred++;continue;}
   const key=JSON.stringify([r.workspaceId,r.groupId,r.tradeAccountId]);
   if(!groups.has(key))groups.set(key,{workspaceId:r.workspaceId,groupId:r.groupId,tradeAccountId:r.tradeAccountId,manifest:[]});
   groups.get(key).manifest.push({legId:r.legId,status:r.status,lots:Number(r.lots),...Object.fromEntries(fields.map(f=>[f,r[f]??null]))});
 }
 const batches=[...groups.values()];
 if(batches.some(b=>b.manifest.length>50))throw Error('GROUP_MANIFEST_LIMIT');
 return {snapshotAt,protectedTickets:[...tickets],batches,counts:{accounts:accounts.size,records:rows.filter(r=>!r.previouslyRetired).length,protected:protectedCount,deferred,candidates:batches.reduce((n,b)=>n+b.manifest.length,0),groups:batches.length}};
}
export async function runRetirement({rows,plan,request,report=()=>{},apply=false}){
 const frozen=buildPlan(rows,plan);
 report({stage:'manifest-verified',...frozen.counts});
 if(!apply)return {...frozen.counts,retired:0};
 let retired=0,deferred=0;
 const reasons={};
 for(const batch of frozen.batches){
   let result;
   try{result=await request({...batch,snapshotAt:frozen.snapshotAt,protectedTickets:frozen.protectedTickets,confirmStateOnly:true});}
   catch{report({stage:'application-stopped',retired,deferred,uncertain:batch.manifest.length});throw Error('OWNER_RETIREMENT_STOPPED');}
   if(!result?.ok||!Number.isSafeInteger(result.retired)||result.retired<0||result.retired>batch.manifest.length
     ||(result.outcome==='APPLIED'?result.retired!==batch.manifest.length:result.retired!==0))throw Error('INVALID_RETIREMENT_RESULT');
   retired+=result.retired;deferred+=batch.manifest.length-result.retired;
   if(result.retired!==batch.manifest.length){const reason=['GROUP_CHANGED_AFTER_SNAPSHOT','LEG_IDENTITY_CHANGED','VERSION_OR_DELIVERY_GUARD','TERMINAL_GUARD'].includes(result.reason)?result.reason:'OTHER_GUARD';reasons[reason]=(reasons[reason]||0)+batch.manifest.length-result.retired;}
   if((retired+deferred)%50===0)report({stage:'progress',retired,deferred});
 }
 report({stage:'complete',...frozen.counts,retired,applyDeferred:deferred,reasons});
 return {...frozen.counts,retired,applyDeferred:deferred};
}
async function main(){
 const env=process.env;
 if(!env.TRADING_OWNER_RETIREMENT_PLAN||!env.CLOUDFLARE_API_TOKEN||!env.CLOUDFLARE_ACCOUNT_ID||!env.MKETY_HISTORY_ADMIN_SECRET)throw Error('PRIVATE_PLAN_CONFIGURATION_REQUIRED');
 const plan=JSON.parse(env.TRADING_OWNER_RETIREMENT_PLAN);
 const config=readFileSync(new URL('../wrangler.toml',import.meta.url),'utf8');
 const block=config.match(/\[\[d1_databases\]\]([\s\S]*?)(?=\n\[\[|$)/)?.[1]||'';
 const name=block.match(/database_name\s*=\s*"([^"]+)"/)?.[1],id=block.match(/database_id\s*=\s*"([^"]+)"/)?.[1];
 if(name!=='trading-staging'||!/^[a-f0-9-]{36}$/i.test(id||''))throw Error('DATABASE_BINDING_MISMATCH');
 const url='https://api.cloudflare.com/client/v4/accounts/'+encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID)+'/d1/database/'+encodeURIComponent(id)+'/query';
 const select=async sql=>{
   if(!/^SELECT\b/i.test(sql))throw Error('READ_ONLY_REQUIRED');
   const response=await fetch(url,{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+env.CLOUDFLARE_API_TOKEN,'content-type':'application/json'},body:JSON.stringify({sql}),signal:AbortSignal.timeout(30000)});
   if(!response.ok)throw Error('DATABASE_READ_FAILED');
   const data=await response.json(),result=data.result?.[0];
   if(!data.success||!result?.success||Number(result.meta?.rows_written||0)!==0)throw Error('DATABASE_READ_FAILED');
   return result.results||[];
 };
 const authority=await select("SELECT active_authority,authority_epoch,writes_fenced FROM trading_storage_control WHERE singleton_id=1");
 if(authority.length!==1||authority[0].active_authority!=='d1'||Number(authority[0].writes_fenced)!==0)throw Error('D1_AUTHORITY_NOT_VERIFIED');
 const rows=await select(`SELECT l.id AS rowId,l.workspace_id AS workspaceId,g.runtime_group_id AS groupId,
 l.runtime_leg_id AS legId,g.trade_account_id AS tradeAccountId,a.account_id AS accountId,a.server_name AS serverName,a.platform,
 l.status,CASE WHEN substr(COALESCE(l.failure_code,''),1,14)='OWNER_RETIRED:' THEN 1 ELSE 0 END AS previouslyRetired,COALESCE(l.remaining_lots,l.lots) AS lots,l.broker_position_id AS brokerPositionId,l.broker_order_id AS brokerOrderId,
 l.originating_order_id AS originatingOrderId,l.opened_at AS openedAt,l.created_at AS legCreatedAt,g.created_at AS groupCreatedAt,g.updated_at AS groupUpdatedAt
 FROM position_legs l JOIN position_groups g ON g.id=l.position_group_id AND g.workspace_id=l.workspace_id
 JOIN trade_accounts a ON a.id=g.trade_account_id AND a.workspace_id=g.workspace_id
 WHERE l.status IN ('OPEN','PENDING') OR substr(COALESCE(l.failure_code,''),1,14)='OWNER_RETIRED:' ORDER BY l.id LIMIT 5001`);
 const apply=env.OWNER_RETIREMENT_APPLY==='true';
 const frozen=buildPlan(rows,plan);
 // Only inspect residual candidate groups. No IDs or payloads leave CI.
 // The final continuation is bounded to the last two owner-confirmed
 // records; if scope grows, do not mutate the enlarged set.
 if(env.OWNER_RETIREMENT_FINAL_TWO==='true' && frozen.counts.candidates>2)throw Error('FINAL_SCOPE_EXCEEDED');
 const classifications={};
 if(env.OWNER_RETIREMENT_FINAL_TWO==='true'){
   for(const b of frozen.batches){
     const quote=v=>"'"+String(v).replaceAll("'","''")+"'";
     const details=await select(`SELECT status,COALESCE(failure_class,'') AS failure_class,
       CASE WHEN lease_expires_at IS NULL THEN 'NO_LEASE' ELSE 'LEASE_PRESENT' END AS lease,
       CASE WHEN next_attempt_at IS NULL THEN 'NO_RETRY_TIME' ELSE 'RETRY_TIME_PRESENT' END AS retry_time,
       CASE WHEN julianday(updated_at)<=julianday(${quote(new Date(frozen.snapshotAt).toISOString())}) THEN 'PRE_SNAPSHOT' ELSE 'POST_OR_UNKNOWN_SNAPSHOT' END AS timing,
       CASE WHEN json_extract(request_payload,'$.groupId')=${quote(b.groupId)} THEN 'EXACT_GROUP' ELSE 'UNKNOWN_GROUP' END AS identity,COUNT(*) AS n
       FROM destination_deliveries WHERE workspace_id=${quote(b.workspaceId)}
         AND destination_type IN ('mt5','ctrader','trade_account')
         AND (destination_ref IS NULL OR destination_ref IN (${quote(b.tradeAccountId)},${quote('trade-account:'+b.tradeAccountId)}))
         AND (status IN ('PENDING','RETRYABLE','UNCERTAIN','RUNNING','PROCESSING','IN_FLIGHT') OR failure_class='STATE_BINDING_PENDING')
         AND (json_extract(request_payload,'$.groupId')=${quote(b.groupId)} OR COALESCE(json_extract(request_payload,'$.groupId'),'')='')
       GROUP BY status,failure_class,lease,retry_time,timing,identity`);
     for(const d of details){
       const key=[['PENDING','RETRYABLE','UNCERTAIN','RUNNING','PROCESSING','IN_FLIGHT','SUCCEEDED'].includes(d.status)?d.status:'OTHER',
         ['','TERMINAL','RETRYABLE','UNCERTAIN','STATE_BINDING_PENDING'].includes(d.failure_class)?d.failure_class||'NONE':'OTHER',d.lease,d.retry_time,d.timing,d.identity].join(':');
       classifications[key]=(classifications[key]||0)+Number(d.n);
     }
   }
   reportFinal({stage:'final-delivery-classifications',classifications});
 }
 function reportFinal(x){console.log(JSON.stringify(x));}
 await runRetirement({rows,plan,apply,report:x=>console.log(JSON.stringify(x)),request:async body=>{
   const response=await fetch('https://trade.mkety.com/api/v1/mkety-admin/trade-repair/owner-retirement',{
     method:'POST',redirect:'error',headers:{'content-type':'application/json','X-Mkety-Admin-Secret':env.MKETY_HISTORY_ADMIN_SECRET},
     body:JSON.stringify(body),signal:AbortSignal.timeout(30000)
   });
   if(!response.ok)throw Error('OWNER_RETIREMENT_HTTP_FAILURE');
   return response.json();
 }});
 // Confirm the six protected identities still exist without exposing them.
 if(apply){
   const remaining=await select(`SELECT l.id AS rowId,g.trade_account_id AS tradeAccountId,a.account_id AS accountId,a.server_name AS serverName,a.platform,
   l.status,l.broker_position_id AS brokerPositionId,l.broker_order_id AS brokerOrderId,l.originating_order_id AS originatingOrderId
   FROM position_legs l JOIN position_groups g ON g.id=l.position_group_id AND g.workspace_id=l.workspace_id
   JOIN trade_accounts a ON a.id=g.trade_account_id AND a.workspace_id=g.workspace_id WHERE l.status IN ('OPEN','PENDING') LIMIT 5001`);
   const protectedCount=plan.protectedTickets.filter(t=>remaining.some(r=>txt(r.accountId)===txt(plan.accountId)&&txt(r.serverName).toLowerCase()===txt(plan.serverName).toLowerCase()&&fields.some(f=>txt(r[f])===txt(t)))).length;
   console.log(JSON.stringify({stage:'post-check',protectedTicketsPresent:protectedCount,remainingActiveRecords:remaining.length}));
   if(protectedCount!==6)throw Error('PROTECTED_POSTCHECK_CHANGED');
   if(env.OWNER_RETIREMENT_FINAL_TWO==='true' && remaining.length!==6)throw Error('FINAL_ACTIVE_COUNT_NOT_SIX');
 }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{console.error('Owner retirement stopped:',/^[A-Z0-9_]+$/.test(error?.message||'')?error.message:'UNEXPECTED_FAILURE');process.exitCode=1;});
