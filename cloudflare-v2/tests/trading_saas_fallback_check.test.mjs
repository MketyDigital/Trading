import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyTradingSaasFallback, verifyWithConfiguredCredentials } from '../../.github/scripts/trading_saas_fallback_check.mjs';

const base={zoneId:'a'.repeat(32),apiToken:'test-only',expectedOrigin:'saas-origin.example.test',sleep:async()=>{}};
function mock(responses){
 const calls=[];
 return {calls,fetchFn:async(url,options)=>{
  calls.push({url,method:options.method,body:options.body});
  assert.equal(options.headers.Authorization,'Bearer test-only');
  assert.ok(responses.length);
  const [status,body]=responses.shift();
  return Response.json(body,{status});
 }};
}
const configured=(status='active',origin=base.expectedOrigin)=>({success:true,result:{origin,status}});
test('routine release checks an active expected fallback with one GET and zero writes',async()=>{
 const {calls,fetchFn}=mock([[200,configured()]]);
 assert.deepEqual(await verifyTradingSaasFallback({...base,fetchFn}),{status:'active',attempts:1});
 assert.equal(calls.length,1);assert.equal(calls[0].method,'GET');assert.equal(calls[0].body,undefined);
});
test('expected pending fallback is polled without provisioning or reconfiguration',async()=>{
 const {calls,fetchFn}=mock([[200,configured('pending_deployment')],[200,configured()]]);
 assert.deepEqual(await verifyTradingSaasFallback({...base,fetchFn}),{status:'active',attempts:2});
 assert.ok(calls.every(c=>c.method==='GET'));
});
test('authentication denial, missing fallback, conflicting origin and unsuccessful API envelopes block release',async()=>{
 for(const [status,body,pattern] of [
  [401,{success:false},/HTTP 401/],[404,{success:false},/HTTP 404/],
  [200,configured('active','different.example.test'),/origin mismatch/],
  [200,{success:false,result:configured().result},/unsuccessful/],
  [200,configured('deployment_timed_out'),/not ready/],
 ]){
  const {calls,fetchFn}=mock([[status,body]]);
  await assert.rejects(verifyTradingSaasFallback({...base,fetchFn}),pattern);
  assert.equal(calls.length,1);assert.equal(calls[0].method,'GET');
 }
});
test('pending activation is bounded and never considered active by inference',async()=>{
 const {calls,fetchFn}=mock([[200,configured('initializing')],[200,configured('initializing')]]);
 await assert.rejects(verifyTradingSaasFallback({...base,fetchFn,maxAttempts:2}),/not active/);
 assert.equal(calls.length,2);
});

test('alternate configured credential is used only after explicit access denial',async()=>{
 const calls=[];
 const fetchFn=async(url,o)=>{
  calls.push({url,method:o.method,auth:o.headers.Authorization});
  return calls.length===1?Response.json({success:false},{status:401}):Response.json(configured());
 };
 const result=await verifyWithConfiguredCredentials({...base,alternateToken:'alternate-test-only',fetchFn});
 assert.deepEqual(result,{status:'active',attempts:1,credential:'alternate'});
 assert.deepEqual(calls.map(x=>x.auth),['Bearer test-only','Bearer alternate-test-only']);
 assert.ok(calls.every(x=>x.method==='GET'&&x.url===calls[0].url));
});
test('primary success does not probe the alternate token',async()=>{
 const {calls,fetchFn}=mock([[200,configured()]]);
 assert.deepEqual(await verifyWithConfiguredCredentials({...base,alternateToken:'alternate-test-only',fetchFn}),{status:'active',attempts:1,credential:'primary'});
 assert.equal(calls.length,1);
});
test('no credential fallback for wrong origin, missing resource, transport failure or rate limit',async()=>{
 for(const [status,body] of [[200,configured('active','wrong.example.test')],[404,{success:false}],[429,{success:false}],[500,{success:false}]]){
  const {calls,fetchFn}=mock([[status,body]]);
  await assert.rejects(verifyWithConfiguredCredentials({...base,alternateToken:'alternate-test-only',fetchFn}));
  assert.equal(calls.length,1);
 }
 let count=0;
 await assert.rejects(verifyWithConfiguredCredentials({...base,alternateToken:'alternate-test-only',fetchFn:async()=>{count++;throw Error('network');}}));
 assert.equal(count,1);
});
test('missing, identical or denied alternate never bypasses verification',async()=>{
 for(const alternateToken of ['',base.apiToken]){
  const {calls,fetchFn}=mock([[403,{success:false}]]);
  await assert.rejects(verifyWithConfiguredCredentials({...base,alternateToken,fetchFn}),/HTTP 403/);
  assert.equal(calls.length,1);
 }
 let count=0;
 await assert.rejects(verifyWithConfiguredCredentials({...base,alternateToken:'alternate-test-only',fetchFn:async()=>{count++;return Response.json({success:false},{status:403});}}),/HTTP 403/);
 assert.equal(count,2);
});
