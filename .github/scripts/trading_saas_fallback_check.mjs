import { pathToFileURL } from 'node:url';

// Routine releases verify existing SaaS infrastructure; provisioning is a
// separate, explicitly authorized operation. Never override a shared origin.
export async function verifyTradingSaasFallback({
  zoneId,apiToken,expectedOrigin,fetchFn=fetch,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),maxAttempts=15,
}={}){
  if(!/^[a-f0-9]{32}$/i.test(String(zoneId||''))||!apiToken||!expectedOrigin)throw Error('SaaS fallback verification configuration missing');
  if(!Number.isSafeInteger(maxAttempts)||maxAttempts<1||maxAttempts>15)throw Error('Invalid fallback verification attempt budget');
  const canonical=value=>String(value??'').trim().toLowerCase().replace(/\.$/,'');
  const expected=canonical(expectedOrigin);
  for(let attempt=1;attempt<=maxAttempts;attempt++){
    let response;
    try{
      response=await fetchFn('https://api.cloudflare.com/client/v4/zones/'+zoneId+'/custom_hostnames/fallback_origin',{
        method:'GET',redirect:'error',headers:{Authorization:'Bearer '+apiToken,Accept:'application/json'},signal:AbortSignal.timeout(10000),
      });
    }catch(cause){
      // Do not log exception messages or headers: malformed secrets may be
      // included in them. Only known transport codes are safe diagnostics.
      const code=cause?.cause?.code??cause?.code;
      const safeCodes=['ENOTFOUND','EAI_AGAIN','ECONNRESET','ECONNREFUSED','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET','ERR_INVALID_CHAR'];
      const category=safeCodes.includes(code)?code:cause?.name==='TimeoutError'?'timeout':'request_error';
      const error=Error('Cloudflare SaaS fallback verification request failed ('+category+')');
      error.transportFailure=true;
      throw error;
    }
    if(!response.ok){
      const error=Error('Cloudflare SaaS fallback verification HTTP '+response.status+'; check zone SSL and Certificates read permission and provision missing infrastructure separately');
      error.httpStatus=response.status;
      throw error;
    }
    let body;
    try{body=await response.json();}catch{throw Error('Cloudflare SaaS fallback returned invalid JSON');}
    if(body?.success!==true||!body.result)throw Error('Cloudflare SaaS fallback verification unsuccessful');
    if(canonical(body.result.origin)!==expected)throw Error('Cloudflare SaaS fallback origin mismatch; refusing to change shared infrastructure');
    if(body.result.status==='active')return {status:'active',attempts:attempt};
    if(!['initializing','pending_deployment'].includes(body.result.status))throw Error('Cloudflare SaaS fallback not ready; inspect provisioning separately');
    if(attempt<maxAttempts)await sleep(2000);
  }
  throw Error('Cloudflare SaaS fallback not active within verification budget');
}
// Both credentials are existing, explicitly configured secrets. An alternative
// is tried for authorization denial (or explicitly enabled transport failure),
// never to override a negative proof.
export async function verifyWithConfiguredCredentials({apiToken,alternateToken,allowTransportFallback=false,...options}={}){
  apiToken=String(apiToken??'').trim();alternateToken=String(alternateToken??'').trim();
  if(!apiToken&&alternateToken)return {...await verifyTradingSaasFallback({...options,apiToken:alternateToken}),credential:'alternate'};
  try{
    return {...await verifyTradingSaasFallback({...options,apiToken}),credential:'primary'};
  }catch(error){
    if(!([401,403].includes(error?.httpStatus)||(allowTransportFallback&&error?.transportFailure===true))||!alternateToken||alternateToken===apiToken)throw error;
    return {...await verifyTradingSaasFallback({...options,apiToken:alternateToken}),credential:'alternate'};
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const proof=await verifyWithConfiguredCredentials({zoneId:process.env.CLOUDFLARE_ZONE_ID,apiToken:process.env.CLOUDFLARE_API_TOKEN,alternateToken:process.env.CLOUDFLARE_SAAS_ALTERNATE_TOKEN,expectedOrigin:process.env.TRADING_SAAS_FALLBACK_ORIGIN,allowTransportFallback:true});
    console.log('Cloudflare for SaaS fallback is active and unchanged; credential source: '+proof.credential);
  }catch(error){console.error(error instanceof Error?error.message:'SaaS fallback verification failed');process.exitCode=1;}
}
