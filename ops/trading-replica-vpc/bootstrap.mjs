import {readFile} from 'node:fs/promises';
import {X509Certificate} from 'node:crypto';
import {inspectPrivateOrigin,resolvePrivateOrigin} from './private-origin.mjs';
import {lookup} from 'node:dns/promises';
import {Client} from 'pg';
import {provisionReplicaRole} from './role.mjs';
import {createServer} from 'node:http';
const server=createServer((req,res)=>{if(req.url!=='/health'){res.writeHead(404).end();return;}res.writeHead(200,{'Content-Type':'application/json'}).end('{"ok":true}');});
server.listen(3000,'0.0.0.0');
let client,replica,tlsProof,stage='confirmation',originChecks;
try{
 if(process.env.TRADING_REPLICA_CONFIRM!=='PROVISION_TRADING_REPLICA_VPC')throw Error('confirmation missing');
 stage='database_url';
 const url=new URL(process.env.TRADING_PG_STAGING_DATABASE_URL||'');
 if(!['postgres:','postgresql:'].includes(url.protocol)||decodeURIComponent(url.pathname)!=='/mkety')throw Error('database identity mismatch');
 stage='ca_read';
 const ca=await readFile('/etc/ssl/certs/coolify-ca.crt','utf8');
 stage='ca_validate';
 const cert=new X509Certificate(ca);
 if(!cert.ca||Date.parse(cert.validTo)<=Date.now()||/PRIVATE KEY/.test(ca))throw Error('trusted CA invalid');
 url.searchParams.set('sslmode','verify-ca');url.searchParams.set('sslrootcert','/etc/ssl/certs/coolify-ca.crt');url.searchParams.set('uselibpqcompat','true');
 stage='private_dns';
 const privateIp=await resolvePrivateOrigin(url.hostname,lookup);
 // Pin the verified IPv4 so dual-stack DNS cannot select a different family.
 // CA verification remains mandatory for the pinned connection.
 url.hostname=privateIp;
 stage='client_config';
 client=new Client({connectionString:url.toString(),connectionTimeoutMillis:10000,query_timeout:30000});
 stage='connect';
 await client.connect();
 stage='private_origin_query';
 const row=(await client.query("SELECT host(inet_server_addr()) AS ip,inet_server_port() AS port,current_database() AS database,(SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS ssl")).rows[0];
 stage='private_origin_gate';
 const origin=inspectPrivateOrigin(row);
 originChecks={...origin.checks,resolvedPeer:origin.ip===privateIp};
 if(!origin.ok||!originChecks.resolvedPeer)throw Error('private TLS origin not verified');
 stage='role_inventory';
 const inventory=(await client.query("SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='trading_replica_vpc') AS existing")).rows[0];
 const recoverExisting=process.env.TRADING_REPLICA_RECOVERY==='RECOVER_UNUSED_TRADING_ROLE_47527450510';
 if(inventory?.existing!==recoverExisting)throw Error('existing replica role or role inventory unavailable');
 stage='role_provision';
 const proof=await provisionReplicaRole(client,{password:process.env.TRADING_REPLICA_PASSWORD,expectedDatabase:'mkety',recoverExisting});
 stage='restricted_login';
 const restrictedUrl=new URL(url);
 restrictedUrl.username='trading_replica_vpc';restrictedUrl.password=process.env.TRADING_REPLICA_PASSWORD;
 replica=new Client({connectionString:restrictedUrl.toString(),connectionTimeoutMillis:10000,query_timeout:10000});
 await replica.connect();
 stage='presented_tls';
 const socket=replica.connection?.stream;
 const peer=socket?.getPeerCertificate?.(true);
 if(!socket?.authorized||!peer?.raw)throw Error('actual TLS peer unavailable');
 const presented=new X509Certificate(peer.raw);
 const now=Date.now();
 const issuerVerified=presented.verify(cert.publicKey)&&presented.checkIssued(cert);
 tlsProof={authorized:socket.authorized===true,issuerVerified,protocol:socket.getProtocol(),leafValid:Date.parse(presented.validFrom)<=now&&Date.parse(presented.validTo)>now,keyType:presented.publicKey.asymmetricKeyType};
 if(!tlsProof.issuerVerified||!tlsProof.leafValid||!['TLSv1.2','TLSv1.3'].includes(tlsProof.protocol))throw Error('presented TLS proof failed');
 await replica.query('BEGIN READ ONLY');
 const login=(await replica.query("SELECT current_user AS role,current_database() AS database,(SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS ssl,active_authority,authority_epoch,writes_fenced FROM trading_storage.authority_control WHERE singleton_id=1")).rows[0];
 if(login?.role!=='trading_replica_vpc'||login.database!=='mkety'||login.ssl!==true||login.active_authority!=='d1'||Number(login.authority_epoch)!==1||login.writes_fenced!==true)throw Error('restricted login proof failed');
 await replica.query('ROLLBACK');await replica.end();replica=null;
 // This transport record is read only by the protected runner; CA is a
 // public certificate, never a private key. The runner never prints it.
 console.log('TRADING_REPLICA_BOOTSTRAP_OK='+JSON.stringify({proof,ip:origin.ip,port:5432,ca,tlsProof}));
}catch(e){
 const message=String(e?.message||'');
 const knownCodes=new Set(['ENOENT','EACCES','EISDIR','ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ECONNRESET','ETIMEDOUT','CERT_HAS_EXPIRED','SELF_SIGNED_CERT_IN_CHAIN','UNABLE_TO_VERIFY_LEAF_SIGNATURE','UNABLE_TO_GET_ISSUER_CERT_LOCALLY','ERR_OSSL_PEM_NO_START_LINE','ERR_TLS_CERT_ALTNAME_INVALID']);
 const rawCode=String(e?.code||'');
 const code=/^[0-9A-Z]{5}$/.test(rawCode)||knownCodes.has(rawCode)?rawCode:'SAFETY_GATE';
 console.log('TRADING_REPLICA_BOOTSTRAP_FAILED='+JSON.stringify({stage,code,originChecks,reason:/^Replica role provisioning failed at [a-z_]+ \([A-Z0-9_]+\)$/.test(message)?message:'bootstrap_safety_gate'}));
}finally{await replica?.end().catch(()=>{});await client?.end().catch(()=>{});}
