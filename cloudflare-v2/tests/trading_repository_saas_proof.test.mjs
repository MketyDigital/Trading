import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {repositorySaasProof,saasProofDigest} from '../../.github/scripts/trading_repository_saas_proof.mjs';
const base={accountId:'a'.repeat(32),zoneName:'example.test',expectedOrigin:'saas.example.test',apiToken:'primary-test',alternateToken:'alternate-test'};
const zoneId='b'.repeat(32);
const zone={id:zoneId,name:base.zoneName,status:'active',account:{id:base.accountId}};
const found={success:true,result:[zone]},active={success:true,result:{origin:base.expectedOrigin,status:'active'}};
function fixture(responses){
 const calls=[];
 return {calls,fetchFn:async(url,options)=>{
   calls.push({url,method:options.method,authorization:options.headers.Authorization});
   assert.equal(options.method,'GET');assert.equal(options.redirect,'error');assert.ok(responses.length);
   const [status,body]=responses.shift();return Response.json(body,{status});
 }};
}
test('repo proof uses the exact account and zone, and exports only the bound digest',async()=>{
 const {calls,fetchFn}=fixture([[200,found],[401,{success:false}],[200,active]]);
 const result=await repositorySaasProof({...base,fetchFn});
 assert.deepEqual(result,{verified:true,digest:saasProofDigest({...base,zoneId}),credential:'alternate'});
 assert.equal(new URL(calls[0].url).searchParams.get('account.id'),base.accountId);
 assert.equal(new URL(calls[0].url).searchParams.get('name'),base.zoneName);
 assert.equal(calls[1].url,calls[2].url);assert.ok(calls[1].url.includes(zoneId));
 assert.notEqual(result.digest,saasProofDigest({...base,zoneId:'c'.repeat(32)}));
 assert.notEqual(result.digest,saasProofDigest({...base,zoneId,accountId:'d'.repeat(32)}));
 assert.notEqual(result.digest,saasProofDigest({...base,zoneId,expectedOrigin:'other.example.test'}));
 assert.doesNotMatch(JSON.stringify(result),/primary-test|alternate-test/);
});
test('unavailable credentials never produce positive proof',async()=>{
 assert.deepEqual(await repositorySaasProof({...base,apiToken:'',alternateToken:''}),{verified:false,reason:'credentials_unavailable'});
 const {fetchFn}=fixture([[401,{success:false}],[403,{success:false}]]);
 assert.deepEqual(await repositorySaasProof({...base,fetchFn}),{verified:false,reason:'zone_access_unavailable'});
 const denied=fixture([[200,found],[401,{success:false}],[403,{success:false}]]);
 assert.deepEqual(await repositorySaasProof({...base,fetchFn:denied.fetchFn}),{verified:false,reason:'fallback_access_denied'});
});
test('conflicting zone, fallback origin, nonactive state and network failures stop the release',async()=>{
 const wrongZone=fixture([[200,{success:true,result:[{...zone,account:{id:'d'.repeat(32)}}]}]]);
 await assert.rejects(repositorySaasProof({...base,fetchFn:wrongZone.fetchFn}),/zone identity mismatch/);
 for(const payload of [{origin:'wrong.example.test',status:'active'},{origin:base.expectedOrigin,status:'deployment_timed_out'}]){
  const {calls,fetchFn}=fixture([[200,found],[200,{success:true,result:payload}]]);
  await assert.rejects(repositorySaasProof({...base,fetchFn}));assert.equal(calls.length,2);
 }
 await assert.rejects(repositorySaasProof({...base,fetchFn:async()=>{throw Error('network');}}),/zone lookup failed/);
});
test('deployment retains staging environment and requires a matching proof or direct positive check',()=>{
 const workflow=readFileSync(new URL('../../.github/workflows/production-cloudflare-deploy.yml',import.meta.url),'utf8');
 const start=workflow.indexOf('  repository-saas-proof:');
 const end=workflow.indexOf('  deploy-paid-access-code-dashboard:',start);
 assert.ok(start>=0&&end>start);
 const proof=workflow.slice(start,end),deploy=workflow.slice(end);
 assert.doesNotMatch(proof,/environment:/);
 assert.match(deploy,/needs: repository-saas-proof/);
 assert.match(deploy,/environment: staging/);
 assert.match(deploy,/REPOSITORY_SAAS_PROOF: \$\{\{ needs\.repository-saas-proof\.outputs\.digest \}\}/);
 assert.match(deploy,/trading_repository_saas_proof\.mjs match/);
 assert.match(deploy,/trading_saas_fallback_check\.mjs/);
});


test('explicit VPC preference uses the alternate credential first for the SaaS endpoint while retaining ordinary zone lookup',async()=>{
 const {calls,fetchFn}=fixture([[200,found],[200,active]]);
 const result=await repositorySaasProof({...base,preferAlternate:true,fetchFn});
 assert.equal(result.verified,true);
 assert.equal(result.credential,'alternate');
 assert.deepEqual(calls.map(c=>c.authorization),['Bearer primary-test','Bearer alternate-test']);
});
test('preferred VPC credential can fall back on denial or transport failure but requires a positive proof',async()=>{
 const {calls,fetchFn}=fixture([[200,found],[403,{success:false}],[200,active]]);
 const result=await repositorySaasProof({...base,preferAlternate:true,fetchFn});
 assert.equal(result.credential,'primary');
 assert.deepEqual(calls.map(c=>c.authorization),['Bearer primary-test','Bearer alternate-test','Bearer primary-test']);
 const recorded=[];
 await assert.rejects(repositorySaasProof({...base,preferAlternate:true,fetchFn:async(url,options)=>{recorded.push(options.headers.Authorization);if(recorded.length===1)return Response.json(found);throw Error('network');}}),/request failed/);
 assert.deepEqual(recorded,['Bearer primary-test','Bearer alternate-test','Bearer primary-test']);
});

test('VPC transport failure can recover using a successful normal credential read',async()=>{
 const recorded=[];
 const fetchFn=async(url,options)=>{
  recorded.push(options.headers.Authorization);
  if(recorded.length===1)return Response.json(found);
  if(recorded.length===2)throw Error('network');
  return Response.json(active);
 };
 const result=await repositorySaasProof({...base,preferAlternate:true,fetchFn});
 assert.equal(result.verified,true);assert.equal(result.credential,'primary');
 assert.deepEqual(recorded,['Bearer primary-test','Bearer alternate-test','Bearer primary-test']);
});
test('credential whitespace is normalized without exposing secret values',async()=>{
 const {calls,fetchFn}=fixture([[200,found],[200,active]]);
 const result=await repositorySaasProof({...base,apiToken:' primary-test\n',alternateToken:' alternate-test\r\n',preferAlternate:true,fetchFn});
 assert.equal(result.credential,'alternate');
 assert.deepEqual(calls.map(c=>c.authorization),['Bearer primary-test','Bearer alternate-test']);
});
