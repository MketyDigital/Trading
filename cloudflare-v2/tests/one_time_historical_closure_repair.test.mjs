import test from 'node:test';
import assert from 'node:assert/strict';
import { runOneTimeRepair } from '../scripts/one_time_historical_closure_repair.mjs';
const item=n=>({rowId:'r'+n,workspaceId:'w',groupId:'g'+n,legId:'l',tradeAccountId:'a',brokerPositionId:'p'+n});
const result=(n,extra={})=>({ok:true,examined:n,protectedOpen:0,eligible:0,applied:0,unchanged:0,deferred:0,unresolved:0,absent:0,...extra});
test('one-time runner freezes manifest and only applies verified identities',async()=>{
 const a=item(1),b=item(2),calls=[];
 const out=await runOneTimeRepair({confirmStateOnly:true,request:async body=>{
   calls.push(body);
   if(body.mode==='discover')return body.afterId===null?{ok:true,manifest:[a,b],nextCursor:b.rowId}:{ok:true,manifest:[],nextCursor:null};
   if(body.mode==='verify')return result(2,{eligible:1,protectedOpen:1,eligibleManifest:[b]});
   assert.deepEqual(body.manifest,[b]);assert.equal(body.confirmStateOnly,true);return result(1,{applied:1});
 }});
 assert.deepEqual(calls.map(c=>c.mode),['discover','discover','verify','apply']);
 assert.equal(out.application.applied,1);assert.equal(out.verification.protectedOpen,1);
});
test('one-time runner rejects substituted identity before any application',async()=>{
 const a=item(1);let applies=0;
 await assert.rejects(runOneTimeRepair({confirmStateOnly:true,request:async body=>{
   if(body.mode==='discover')return{ok:true,manifest:[a],nextCursor:null};
   if(body.mode==='verify')return result(1,{eligible:1,eligibleManifest:[{...a,brokerPositionId:'foreign'}]});
   applies++;return result(1,{applied:1});
 }}),/ELIGIBILITY_IDENTITY_MISMATCH/);
 assert.equal(applies,0);
});
test('uncertain apply is not automatically retried',async()=>{
 const a=item(1);let applies=0;
 await assert.rejects(runOneTimeRepair({confirmStateOnly:true,request:async body=>{
   if(body.mode==='discover')return{ok:true,manifest:[a],nextCursor:null};
   if(body.mode==='verify')return result(1,{eligible:1,eligibleManifest:[a]});
   applies++;throw Error('timeout');
 }}),/STATE_ONLY_APPLICATION_STOPPED/);
 assert.equal(applies,1);
});
