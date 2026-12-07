import {readFile} from 'node:fs/promises';
import {X509Certificate} from 'node:crypto';
import {lookup} from 'node:dns/promises';
import {createServer} from 'node:http';
import {Client} from 'pg';
import {inspectPrivateOrigin,resolvePrivateOrigin} from './private-origin.mjs';
import {prepareTradingStandbyTarget} from './persistence/trading_standby_target_install.js';
createServer((req,res)=>{if(req.url!=='/health'){res.writeHead(404).end();return;}res.writeHead(200,{'Content-Type':'application/json'}).end('{"ok":true}');}).listen(3000,'0.0.0.0');
let client,stage='confirmation';
try{
 const confirmation=process.env.TRADING_STANDBY_CONFIRM;
 if(!['PREPARE_TRADING_PASSIVE_STANDBY','PREPARE_TRADING_REVERSE_QUEUE'].includes(confirmation))throw Error('confirmation missing');
 stage='private_connection';
 const url=new URL(process.env.TRADING_PG_STAGING_DATABASE_URL||'');
 if(!['postgres:','postgresql:'].includes(url.protocol)||decodeURIComponent(url.pathname)!=='/mkety')throw Error('database mismatch');
 const caPath='/etc/ssl/certs/coolify-ca.crt',ca=await readFile(caPath,'utf8'),cert=new X509Certificate(ca);
 if(!cert.ca||Date.parse(cert.validTo)<=Date.now()||ca.includes('PRIVATE KEY'))throw Error('CA invalid');
 const ip=await resolvePrivateOrigin(url.hostname,lookup);url.hostname=ip;
 url.searchParams.set('sslmode','verify-ca');url.searchParams.set('sslrootcert',caPath);url.searchParams.set('uselibpqcompat','true');
 client=new Client({connectionString:url.toString(),connectionTimeoutMillis:10000,query_timeout:45000});await client.connect();
 const row=(await client.query("SELECT host(inet_server_addr()) AS ip,inet_server_port() AS port,current_database() AS database,(SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS ssl")).rows[0];
 const origin=inspectPrivateOrigin(row);
 if(!origin.ok||origin.ip!==ip||!client.connection?.stream?.authorized)throw Error('Private TLS verification failed');
 stage='install_scoped_target';
 const result=await prepareTradingStandbyTarget(client,{expectedDatabase:'mkety',prepareReverse:confirmation==='PREPARE_TRADING_REVERSE_QUEUE'});
 console.log('TRADING_STANDBY_TARGET_OK='+JSON.stringify(result));
}catch(e){const code=String(e?.code||'');console.log('TRADING_STANDBY_TARGET_FAILED='+JSON.stringify({stage,code:/^[0-9A-Z]{5}$/.test(code)?code:'SAFETY_GATE'}));}
finally{await client?.end().catch(()=>{});}
