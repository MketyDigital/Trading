import {readFile} from 'node:fs/promises';
import {X509Certificate} from 'node:crypto';
import {isIP} from 'node:net';
import {Client} from 'pg';
import {provisionReplicaRole} from './role.mjs';
import {createServer} from 'node:http';
const server=createServer((req,res)=>{if(req.url!=='/health'){res.writeHead(404).end();return;}res.writeHead(200,{'Content-Type':'application/json'}).end('{"ok":true}');});
server.listen(3000,'0.0.0.0');
let client;
try{
 if(process.env.TRADING_REPLICA_CONFIRM!=='PROVISION_TRADING_REPLICA_VPC')throw Error('confirmation missing');
 const url=new URL(process.env.TRADING_PG_STAGING_DATABASE_URL||'');
 if(!['postgres:','postgresql:'].includes(url.protocol)||decodeURIComponent(url.pathname)!=='/mkety')throw Error('database identity mismatch');
 const ca=await readFile('/etc/ssl/certs/coolify-ca.crt','utf8');
 const cert=new X509Certificate(ca);
 if(!cert.ca||Date.parse(cert.validTo)<=Date.now()||/PRIVATE KEY/.test(ca))throw Error('trusted CA invalid');
 url.searchParams.set('sslmode','verify-ca');url.searchParams.set('sslrootcert','/etc/ssl/certs/coolify-ca.crt');url.searchParams.set('uselibpqcompat','true');
 client=new Client({connectionString:url.toString(),connectionTimeoutMillis:10000,query_timeout:30000});
 await client.connect();
 const row=(await client.query("SELECT host(inet_server_addr()) AS ip,inet_server_port() AS port,current_database() AS database,(SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS ssl")).rows[0];
 if(row?.database!=='mkety'||row.ssl!==true||row.port!==5432||isIP(row.ip)!==4||!(/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(row.ip)))throw Error('private TLS origin not verified');
 const proof=await provisionReplicaRole(client,{password:process.env.TRADING_REPLICA_PASSWORD,expectedDatabase:'mkety'});
 // This transport record is read only by the protected runner; CA is a
 // public certificate, never a private key. The runner never prints it.
 console.log('TRADING_REPLICA_BOOTSTRAP_OK='+JSON.stringify({proof,ip:row.ip,port:row.port,ca}));
}catch(e){
 const message=String(e?.message||'');
 console.log('TRADING_REPLICA_BOOTSTRAP_FAILED='+JSON.stringify({reason:/^Replica role provisioning failed at [a-z_]+ \([A-Z0-9_]+\)$/.test(message)?message:'bootstrap_safety_gate'}));
}finally{await client?.end().catch(()=>{});}
