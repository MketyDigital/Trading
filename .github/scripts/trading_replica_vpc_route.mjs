// Keep provider messages private: export only fixed categories.
export function classifyHyperdriveErrors(errors){
 const codes=(Array.isArray(errors)?errors:[]).map(x=>x?.code).filter(x=>Number.isSafeInteger(x)&&x>=1000&&x<=9999999).slice(0,8);
 const m=(Array.isArray(errors)?errors:[]).map(x=>String(x?.message||'')).join(' ').toLowerCase();
 const kind=/destination_not_found/.test(m)?'route_not_ready':/cert|tls|ssl|handshake/.test(m)?'tls':/password|authentication|credential|pg_hba/.test(m)?'authentication':/connection_refused|connection refused/.test(m)?'connection_refused':/timeout|timed out/.test(m)?'timeout':codes.includes(2015)?'generic_2015':'other';
 return {codes,kind};
}
export async function createWhenRoutable({create,assertAbsent,pause,onRetry=()=>{}}){
 for(let attempt=1;attempt<=10;attempt++){
  try{return await create();}
  catch(e){
   if(e.apiKind!=='route_not_ready'||attempt===10)throw e;
   await assertAbsent();
   onRetry(attempt);
   await pause(6000);
  }
 }
 throw Error('Hyperdrive registration exhausted');
}
