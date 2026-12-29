import {createHash} from 'node:crypto';
import {appendFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {verifyWithConfiguredCredentials} from './trading_saas_fallback_check.mjs';

const idPattern=/^[a-f0-9]{32}$/i;
const denied=error=>[401,403].includes(error?.httpStatus);

// The proof contains no credential and binds the positive Cloudflare result
// to the exact account, zone, and configured fallback origin.
export function saasProofDigest({accountId,zoneId,expectedOrigin}){
  if(!idPattern.test(accountId||'')||!idPattern.test(zoneId||'')||!expectedOrigin)throw Error('Invalid SaaS proof identity');
  return createHash('sha256').update(JSON.stringify([accountId.toLowerCase(),zoneId.toLowerCase(),expectedOrigin.toLowerCase()])).digest('hex');
}

export async function repositorySaasProof({accountId,zoneName,expectedOrigin,apiToken,alternateToken,preferAlternate=false,fetchFn=fetch,sleep}={}){
  const candidates=[...new Set([apiToken,alternateToken].map(t=>String(t??'').trim()).filter(Boolean))];
  if(!candidates.length||!accountId)return {verified:false,reason:'credentials_unavailable'};
  if(!idPattern.test(accountId)||!zoneName||!expectedOrigin)throw Error('Invalid repository SaaS proof configuration');
  const url=new URL('https://api.cloudflare.com/client/v4/zones');
  url.searchParams.set('name',zoneName);
  url.searchParams.set('status','active');
  url.searchParams.set('account.id',accountId);
  let zoneId;
  for(const token of candidates){
    let response;
    try{response=await fetchFn(url.href,{method:'GET',redirect:'error',headers:{Authorization:'Bearer '+token,Accept:'application/json'},signal:AbortSignal.timeout(10000)});}
    catch{throw Error('Repository SaaS zone lookup failed');}
    if([401,403].includes(response.status))continue;
    if(!response.ok)throw Error('Repository SaaS zone lookup HTTP '+response.status);
    let body;
    try{body=await response.json();}catch{throw Error('Repository SaaS zone lookup returned invalid JSON');}
    if(body?.success!==true||!Array.isArray(body.result))throw Error('Repository SaaS zone lookup unsuccessful');
    if(!body.result.length)continue; // token may have no visibility into this account
    const matches=body.result.filter(row=>row.name===zoneName&&row.status==='active'&&row.account?.id===accountId&&idPattern.test(row.id));
    if(matches.length!==1||body.result.length!==1)throw Error('Repository SaaS zone identity mismatch');
    zoneId=matches[0].id;break;
  }
  if(!zoneId)return {verified:false,reason:'zone_access_unavailable'};
  try{
    // Resolve zone identity with the normal credential, but honor explicit
    // selection of the VPC credential for this read-only SaaS endpoint.
    const reverse=preferAlternate&&candidates.length===2;
    const result=await verifyWithConfiguredCredentials({zoneId,expectedOrigin,apiToken:candidates[reverse?1:0],alternateToken:candidates[reverse?0:1],allowTransportFallback:true,fetchFn,...(sleep?{sleep}:{})});
    const credential=reverse?(result.credential==='primary'?'alternate':'primary'):result.credential;
    return {verified:true,digest:saasProofDigest({accountId,zoneId,expectedOrigin}),credential};
  }catch(error){
    if(denied(error))return {verified:false,reason:'fallback_access_denied'};
    throw error;
  }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    if(process.argv[2]==='match'){
      const expected=saasProofDigest({accountId:process.env.CLOUDFLARE_ACCOUNT_ID,zoneId:process.env.CLOUDFLARE_ZONE_ID,expectedOrigin:process.env.TRADING_SAAS_FALLBACK_ORIGIN});
      if(process.env.REPOSITORY_SAAS_PROOF!==expected)throw Error('Repository SaaS proof does not match deployment account, zone and origin');
      console.log('Verified repository SaaS proof matches the production target.');
    }else{
      console.log(process.env.CLOUDFLARE_SAAS_ALTERNATE_TOKEN?'SaaS read preference: configured VPC credential':'SaaS read preference: normal credential (VPC credential unavailable)');
      const proof=await repositorySaasProof({accountId:process.env.CLOUDFLARE_ACCOUNT_ID,zoneName:process.env.TRADING_SAAS_ZONE,expectedOrigin:process.env.TRADING_SAAS_FALLBACK_ORIGIN,apiToken:process.env.CLOUDFLARE_API_TOKEN,alternateToken:process.env.CLOUDFLARE_SAAS_ALTERNATE_TOKEN,preferAlternate:true});
      if(proof.verified){
        appendFileSync(process.env.GITHUB_OUTPUT,'digest='+proof.digest+'\n');
        console.log('Repository-scoped SaaS fallback active; credential source: '+proof.credential);
      }else{
        console.log('Repository-scoped proof unavailable ('+proof.reason+'); deployment must obtain its own positive proof.');
      }
    }
  }catch(error){console.error(error instanceof Error?error.message:'Repository SaaS proof failed');process.exitCode=1;}
}
