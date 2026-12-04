import test from 'node:test';import assert from 'node:assert/strict';import {buildPlan,runRetirement} from '../scripts/owner_confirmed_retirement.mjs';
const at='2026-01-02T00:00:00Z',old='2026-01-01T00:00:00Z';
const plan={confirmStateOnly:true,scope:'owner-confirmed-existing-accounts',snapshotAt:at,expectedAccounts:2,accountId:'fixture-account',serverName:'fixture-server',protectedTickets:['100','101','102','103','104','105']};
const row=(n,patch={})=>({rowId:'r'+n,workspaceId:'ws',tradeAccountId:'a',groupId:'g'+n,legId:'l'+n,accountId:'fixture-account',serverName:'fixture-server',platform:'mt5',status:n===100?'OPEN':'PENDING',lots:0.2,brokerPositionId:n===100?String(n):null,brokerOrderId:n!==100?String(n):null,originatingOrderId:null,groupCreatedAt:old,groupUpdatedAt:old,legCreatedAt:old,...patch});
const rows=[...plan.protectedTickets.map(Number).map(n=>row(n)),row(200,{tradeAccountId:'b',accountId:'other',platform:'ctrader'}),row(300,{groupUpdatedAt:'2026-01-03T00:00:00Z'}),row(400,{brokerOrderId:'100'})];
test('private exact ticket match excludes six, cross-account collision and later activity',async()=>{
 const safe=rows.map(r=>r.rowId==='r400'?{...r,tradeAccountId:'b',accountId:'other'}:r);
 const frozen=buildPlan(safe,plan);
 assert.deepEqual(frozen.counts,{accounts:2,records:9,protected:7,deferred:1,candidates:1,groups:1});
 let calls=0;
 const preview=await runRetirement({rows:safe,plan,request:()=>{calls++;throw Error('no apply');}});
 assert.equal(preview.retired,0);assert.equal(calls,0);
 const applied=await runRetirement({rows:safe,plan,apply:true,request:async b=>{calls++;assert.equal(b.manifest[0].legId,'l200');return {ok:true,outcome:'APPLIED',retired:1};}});
 assert.equal(applied.retired,1);assert.equal(calls,1);
 assert.throws(()=>buildPlan(rows,plan),/PROTECTED_TICKET_NOT_UNIQUE/);
 assert.throws(()=>buildPlan(safe.filter(r=>r.rowId!=='r101'),plan),/PROTECTED_TICKET_NOT_UNIQUE/);
});
