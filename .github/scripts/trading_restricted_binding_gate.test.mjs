import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assertRestrictedBinding} from './trading_restricted_binding_gate.mjs';
const id='a'.repeat(32);
const fixture=()=>({expectedId:id,resource:{id,name:'mkety-trading-replica-vpc',origin:{database:'mkety',user:'trading_replica_vpc',service_id:'11111111-1111-4111-8111-111111111111'},caching:{disabled:true}},proof:{hyperdriveId:id,ok:true,cleanup:'deleted',productionBindingChanged:false,probe:{ok:true,restrictedRole:true,readOnly:true,fenced:true,lockVerified:true,authority:'d1',epoch:1}}});
test('accepts exact isolated candidate with complete proof',()=>assert.equal(assertRestrictedBinding(fixture()),true));
for(const [label,mutate] of [
 ['shared pool',x=>x.resource.name='mkety-production-db-v2'],
 ['legacy pool',x=>x.resource.name='mkety-production-db'],
 ['elevated role',x=>x.resource.origin.user='postgres'],
 ['wrong database',x=>x.resource.origin.database='other'],
 ['non-VPC route',x=>delete x.resource.origin.service_id],
 ['legacy access route',x=>x.resource.origin.access_client_id='legacy'],
 ['cache not disabled',x=>x.resource.caching.disabled=false],
 ['wrong pool id',x=>x.resource.id='b'.repeat(32)],
 ['missing proof',x=>delete x.proof],
 ['proof from another pool',x=>x.proof.hyperdriveId='b'.repeat(32)],
 ['failed connection',x=>x.proof.probe.ok=false],
 ['unrestricted role',x=>x.proof.probe.restrictedRole=false],
 ['not read only',x=>x.proof.probe.readOnly=false],
 ['not fenced',x=>x.proof.probe.fenced=false],
 ['lock not verified',x=>x.proof.probe.lockVerified=false],
 ['authority switched',x=>x.proof.probe.authority='postgres'],
 ['epoch changed',x=>x.proof.probe.epoch=2],
 ['cleanup unconfirmed',x=>x.proof.cleanup='unconfirmed'],
 ['binding already changed',x=>x.proof.productionBindingChanged=true]
])test('rejects '+label,()=>{const x=fixture();mutate(x);assert.throws(()=>assertRestrictedBinding(x));});
