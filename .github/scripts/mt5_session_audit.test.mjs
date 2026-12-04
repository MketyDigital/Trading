import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectSession} from './mt5_session_audit.mjs';
import {encryptConnectionCredentials} from '../../cloudflare-v2/src/security/connection_credentials.js';
import {createMt5TokenForTest} from '../../ctrader-cbot-gateway/src/mt5_protocol.js';
const masterKey=Buffer.alloc(32,7).toString('base64');
const opts={masterKey,signingKey:'fixture-signing',controlSecret:'fixture-control',gatewayUrl:'https://gateway.example:25345',now:1000};
async function row(gatewayUrl=opts.gatewayUrl,expiry=500){
 return {id:'a',platform:'mt5',provider_mode:'mt5_connector',account_id:'123',server_name:'Demo',environment:'demo',is_active:1,execution_enabled:1,open_legs:8,pending_legs:2,
 credential_ciphertext:await encryptConnectionCredentials('mt5_connector',{gatewayUrl,controlSecret:opts.controlSecret,connectionToken:createMt5TokenForTest({accountRowId:'a',expiresAt:expiry},opts.signingKey)},masterKey)};
}
test('offline result includes expired stored pair status but never credentials',async()=>{
 const out=await inspectSession(await row(),{...opts,fetchFn:async(url,options)=>{assert.equal(options.method,'GET');assert.equal(options.redirect,'error');return Response.json({reason:'MT5_CONNECTOR_OFFLINE'},{status:404});}});
 assert.equal(out.session,'OFFLINE');assert.equal(out.storedPairToken,'TOKEN_EXPIRED');assert.equal(out.open,8);assert.equal(JSON.stringify(out).includes('fixture'),false);
});
test('stored gateway drift cannot send secrets to a different host',async()=>{
 const out=await inspectSession(await row('https://untrusted.example',2000),{...opts,fetchFn:async url=>{assert.equal(new URL(url).origin,opts.gatewayUrl);return Response.json({online:true,accountRowId:'a',identity:{accountNumber:'123',serverName:'Demo',isLive:false},lastHeartbeatAt:900});}});
 assert.equal(out.storedGatewayMatches,false);assert.equal(out.session,'ONLINE_IDENTITY_MATCH');assert.equal(out.heartbeat,'RECENT');
});

test('missing CI gateway secrets uses stored credential only for the trusted gateway and reports unverified expiry',async()=>{
 const out=await inspectSession(await row(),{...opts,controlSecret:undefined,signingKey:undefined,fetchFn:async(url,options)=>{assert.equal(new URL(url).origin,opts.gatewayUrl);assert.equal(options.headers.Authorization,'Bearer fixture-control');return Response.json({reason:'MT5_CONNECTOR_OFFLINE'},{status:404});}});
 assert.equal(out.session,'OFFLINE');assert.equal(out.storedControlMatches,null);assert.equal(out.storedPairToken,'UNVERIFIED_EXPIRED_CLAIM');
 const drift=await inspectSession(await row('https://untrusted.example'),{...opts,controlSecret:undefined,signingKey:undefined,fetchFn:()=>{throw Error('must not probe');}});
 assert.equal(drift.session,'STORED_GATEWAY_DRIFT_NO_PROBE');
});
