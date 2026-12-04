import { pathToFileURL } from 'node:url';

const fields=['rowId','workspaceId','groupId','legId','tradeAccountId','brokerPositionId'];
const counts=['examined','protectedOpen','eligible','applied','unchanged','deferred','unresolved','absent'];
const key=item=>JSON.stringify(fields.map(f=>item[f]));
const valid=item=>item&&fields.every(f=>typeof item[f]==='string'&&item[f].length>0&&item[f].length<=256);
const blank=()=>Object.fromEntries(counts.map(f=>[f,0]));
function addTotals(total,result,expected){
 if(!result?.ok||counts.some(f=>!Number.isSafeInteger(result[f])||result[f]<0)||result.examined!==expected)throw Error('INVALID_BATCH_RESULT');
 if(counts.filter(f=>f!=='examined').reduce((sum,f)=>sum+result[f],0)!==expected)throw Error('INVALID_BATCH_COUNTS');
 for(const f of counts)total[f]+=result[f];
}

export async function runOneTimeRepair({request,confirmStateOnly=false,report=()=>{},maxCandidates=2000,diagnosticOnly=false}){
 if(!diagnosticOnly&&confirmStateOnly!==true)throw Error('STATE_ONLY_CONFIRMATION_REQUIRED');
 const manifest=[],seen=new Set(),cursors=new Set();
 let cursor=null;
 // Finish discovery before any repair. No moving age/window or repeat scan.
 do{
   const page=await request({mode:'discover',afterId:cursor});
   if(!page?.ok||!Array.isArray(page.manifest)||page.manifest.length>100||page.manifest.some(item=>!valid(item)))throw Error('INVALID_MANIFEST_PAGE');
   for(const item of page.manifest){
     if(seen.has(item.rowId))throw Error('DUPLICATE_MANIFEST_ROW');
     seen.add(item.rowId);manifest.push(item);
     if(manifest.length>maxCandidates)throw Error('MANIFEST_LIMIT_EXCEEDED');
   }
   if(page.nextCursor!==null&&(typeof page.nextCursor!=='string'||!page.manifest.length||page.nextCursor!==page.manifest.at(-1).rowId||cursors.has(page.nextCursor)))throw Error('INVALID_MANIFEST_CURSOR');
   cursor=page.nextCursor;if(cursor!==null)cursors.add(cursor);
 }while(cursor!==null);
 report({stage:'manifest',candidates:manifest.length});
 if(diagnosticOnly){
   // Sample newest and oldest candidate for each account (bounded 20
   // accounts), never repeat the full failed sweep and never apply writes.
   const accounts=new Map();
   for(const item of manifest){
     const accountKey=JSON.stringify([item.workspaceId,item.tradeAccountId]);
     if(!accounts.has(accountKey))accounts.set(accountKey,[]);
     accounts.get(accountKey).push(item);
   }
   const sample=[];
   for(const rows of [...accounts.values()].slice(0,20)){
     rows.sort((a,b)=>(Number(b.openedAt)||0)-(Number(a.openedAt)||0));
     sample.push(rows[0]);if(rows.length>1)sample.push(rows.at(-1));
   }
   const verification=blank(),reasons={};
   for(let i=0;i<sample.length;i+=5){
     const batch=sample.slice(i,i+5);
     const result=await request({mode:'verify',diagnostic:true,manifest:batch});
     addTotals(verification,result,batch.length);
     for(const [reason,n] of Object.entries(result.reasons||{})){
       if(!/^[A-Z0-9_]{1,100}$/.test(reason)||!Number.isSafeInteger(n)||n<0||n>batch.length)throw Error('INVALID_DIAGNOSTIC_REASON');
       reasons[reason]=(reasons[reason]||0)+n;
     }
   }
   report({stage:'diagnostic-complete',accounts:accounts.size,sampledAccounts:Math.min(accounts.size,20),...verification,reasons});
   return {manifestSize:manifest.length,verification,reasons};
 }
 const verification=blank(),eligible=[];
 for(let i=0;i<manifest.length;i+=5){
   const batch=manifest.slice(i,i+5);
   const result=await request({mode:'verify',manifest:batch});
   addTotals(verification,result,batch.length);
   if(!Array.isArray(result.eligibleManifest)||result.eligibleManifest.length!==result.eligible)throw Error('INVALID_ELIGIBLE_MANIFEST');
   const allowed=new Set(batch.map(key)),selected=new Set();
   for(const item of result.eligibleManifest){
     if(!valid(item)||!allowed.has(key(item))||selected.has(key(item)))throw Error('ELIGIBILITY_IDENTITY_MISMATCH');
     selected.add(key(item));eligible.push(item);
   }
   if((i+5)%50===0)report({stage:'verification-progress',...verification});
 }
 report({stage:'verification-complete',...verification});
 const application=blank();
 for(let i=0;i<eligible.length;i+=5){
   const batch=eligible.slice(i,i+5);
   // Each apply obtains fresh broker proof and checks authoritative versions.
   // An uncertain HTTP result stops this run; never automatically resend.
   try{
     const result=await request({mode:'apply',confirmStateOnly:true,manifest:batch});
     addTotals(application,result,batch.length);
   }catch{
     report({stage:'application-stopped',...application,uncertainBatch:batch.length});
     throw Error('STATE_ONLY_APPLICATION_STOPPED');
   }
   if((i+5)%50===0)report({stage:'application-progress',...application});
 }
 report({stage:'application-complete',...application});
 return {manifestSize:manifest.length,verification,application};
}

async function main(){
 const secret=process.env.MKETY_HISTORY_ADMIN_SECRET;
 const diagnosticOnly=process.env.MKETY_HISTORY_DIAGNOSTIC_ONLY==='true';
 if(!secret||(!diagnosticOnly&&process.env.MKETY_HISTORY_CONFIRM_STATE_ONLY!=='true'))throw Error('REPAIR_CONFIGURATION_MISSING');
 await runOneTimeRepair({diagnosticOnly,confirmStateOnly:!diagnosticOnly,report:value=>console.log(JSON.stringify(value)),request:async body=>{
   const response=await fetch('https://trade.mkety.com/api/v1/mkety-admin/trade-repair/historical-closures',{
     method:'POST',redirect:'error',headers:{'content-type':'application/json','X-Mkety-Admin-Secret':secret},body:JSON.stringify(body),signal:AbortSignal.timeout(90000)
   });
   if(!response.ok)throw Error('HISTORICAL_REPAIR_HTTP_'+response.status);
   return response.json();
 }});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{console.error('Historical repair stopped:',String(error.message).match(/^[A-Z0-9_]+$/)?.[0]||'UNEXPECTED_FAILURE');process.exitCode=1;});
