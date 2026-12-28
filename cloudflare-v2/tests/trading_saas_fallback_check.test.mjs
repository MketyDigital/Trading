import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyTradingSaasFallback } from '../../.github/scripts/trading_saas_fallback_check.mjs';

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
