import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync,readdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { provisionReplicaRole,REPLICA_ROLE,REPLICA_TABLES,scramVerifier } from '../../ops/trading-replica-vpc/role.mjs';
const require=createRequire(new URL('../../cloudflare-v2/package.json',import.meta.url));
const {Client}=require('pg');
test('SCRAM verifier never contains the generated password',()=>{
 const p='a'.repeat(64);
 assert.match(scramVerifier(p,Buffer.alloc(16)),/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
 assert.ok(!scramVerifier(p).includes(p));
 assert.throws(()=>scramVerifier("bad'password"));
});
test('disposable PostgreSQL: fail closed on inherited access, verify role login and exact passive lock/DML grants',async()=>{
 const raw=process.env.TRADING_REPLICA_TEST_URL;
 assert.ok(raw);
 const u=new URL(raw);assert.equal(u.hostname,'127.0.0.1');assert.equal(u.pathname,'/trading_ci');assert.equal(u.username,'trading_ci');
 const admin=new Client({connectionString:raw});await admin.connect();
 try{
 await admin.query('CREATE ROLE trading_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT');
 await admin.query('CREATE SCHEMA trading_storage AUTHORIZATION trading_owner');
 // Build the exact existing reviewed schema as the restricted owner.
 await admin.query('SET ROLE trading_owner');
 const dir=new URL('../../cloudflare-v2/db/postgres-migrations/',import.meta.url);
 for(const file of readdirSync(dir).filter(x=>x.endsWith('.sql')).sort())await admin.query(readFileSync(new URL(file,dir),'utf8'));
 await admin.query('CREATE TABLE trading_storage.schema_migrations(version text PRIMARY KEY)');
 await admin.query('RESET ROLE');
 await admin.query('CREATE TABLE public.other_product_private(id integer)');
 await admin.query('GRANT SELECT ON public.other_product_private TO PUBLIC');
 const password=randomBytes(32).toString('hex');
 await assert.rejects(provisionReplicaRole(admin,{password,expectedDatabase:'trading_ci'}),/verify_scope/);
 assert.equal((await admin.query("SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='trading_replica_vpc') AS exists")).rows[0].exists,false);
 await admin.query('REVOKE SELECT ON public.other_product_private FROM PUBLIC');
 const proof=await provisionReplicaRole(admin,{password,expectedDatabase:'trading_ci'});
 assert.equal(proof.tables,REPLICA_TABLES.length);
 await assert.rejects(provisionReplicaRole(admin,{password,expectedDatabase:'trading_ci'}),/identity/);
 u.username=REPLICA_ROLE;u.password=password;
 const replica=new Client({connectionString:u.toString()});await replica.connect();
 try{
 assert.equal((await replica.query('SELECT current_user AS role')).rows[0].role,REPLICA_ROLE);
 await replica.query('BEGIN');
 assert.equal((await replica.query('SELECT active_authority FROM trading_storage.authority_control WHERE singleton_id=1 FOR SHARE')).rows[0].active_authority,'d1');
 await replica.query("INSERT INTO trading_storage.trading_workspace_access(id) VALUES('00000000-0000-4000-8000-000000000001')");
 await replica.query('ROLLBACK');
 await assert.rejects(replica.query("UPDATE trading_storage.authority_control SET writes_fenced=false WHERE singleton_id=1"),e=>e.code==='42501');
 await assert.rejects(replica.query('SELECT * FROM public.other_product_private'),e=>e.code==='42501');
 await assert.rejects(replica.query('CREATE TABLE trading_storage.unauthorized(id int)'),e=>e.code==='42501');
 await assert.rejects(provisionReplicaRole(admin,{password:randomBytes(32).toString('hex'),expectedDatabase:'trading_ci',recoverExisting:true}),/recovery_scope/);
 }finally{await replica.end();}
 const next=randomBytes(32).toString('hex');
 await admin.query('GRANT TRUNCATE ON trading_storage.trading_events TO trading_replica_vpc');
 await assert.rejects(provisionReplicaRole(admin,{password:next,expectedDatabase:'trading_ci',recoverExisting:true}),/recovery_scope/);
 await admin.query('REVOKE TRUNCATE ON trading_storage.trading_events FROM trading_replica_vpc');
 await provisionReplicaRole(admin,{password:next,expectedDatabase:'trading_ci',recoverExisting:true});
 u.password=next;
 const recovered=new Client({connectionString:u.toString()});await recovered.connect();await recovered.end();
 }finally{await admin.end();}
});

import {inspectPrivateOrigin,privateIpv4,resolvePrivateOrigin} from '../../ops/trading-replica-vpc/private-origin.mjs';
test('private origin proof accepts only verified TLS, exact DB, port and private IPv4 including mapped addresses',()=>{
 const row={database:'mkety',ssl:true,port:5432,ip:'172.19.0.5'};
 assert.deepEqual(inspectPrivateOrigin(row),{ok:true,ip:row.ip,checks:{database:true,tls:true,port:true,privateIpv4:true}});
 for(const ip of ['::ffff:172.19.0.5','::ffff:ac13:5'])assert.equal(inspectPrivateOrigin({...row,ip,port:'5432'}).ip,row.ip);
 for(const ip of ['127.0.0.1','169.254.1.1','100.64.0.1','172.32.0.1','8.8.8.8','::ffff:8.8.8.8','::1','fd00::1','10.0.0.999',null])assert.equal(privateIpv4(ip),null);
 for(const patch of [{ssl:false},{ssl:'true'},{database:'other'},{port:6432},{ip:'8.8.8.8'}])assert.equal(inspectPrivateOrigin({...row,...patch}).ok,false);
 assert.equal(inspectPrivateOrigin(null).ok,false);
});

test('private DNS resolution pins one IPv4 and rejects public, mixed, empty and ambiguous origins',async()=>{
 const record=(address,family=4)=>({address,family});
 const resolve=rows=>resolvePrivateOrigin('internal-db',async(host,options)=>{assert.equal(host,'internal-db');assert.equal(options.family,4);assert.equal(options.all,true);return rows;});
 assert.equal(await resolve([record('10.11.0.2'),record('10.11.0.2')]),'10.11.0.2');
 assert.equal(await resolvePrivateOrigin('192.168.2.4',async()=>{throw Error('unexpected DNS');}),'192.168.2.4');
 for(const rows of [[],[record('8.8.8.8')],[record('10.0.0.1'),record('8.8.8.8')],[record('10.0.0.1'),record('10.0.0.2')],[record('fd00::1',6)]])await assert.rejects(resolve(rows));
 await assert.rejects(resolvePrivateOrigin('8.8.8.8',async()=>[]));
});

import {classifyHyperdriveErrors,createWhenRoutable} from './trading_replica_vpc_route.mjs';
test('classify provider errors without exposing raw text; retry only explicit routing propagation',async()=>{
 assert.deepEqual(classifyHyperdriveErrors([{code:2015,message:'destination_not_found internal details'}]),{codes:[2015],kind:'route_not_ready'});
 assert.equal(classifyHyperdriveErrors([{code:2015,message:'TLS cert validation failed'}]).kind,'tls');
 assert.equal(classifyHyperdriveErrors([{code:2015,message:'Internal error'}]).kind,'generic_2015');
 let calls=0,checks=0,pauses=0;
 const transient=Object.assign(Error('safe'),{apiKind:'route_not_ready'});
 assert.equal(await createWhenRoutable({create:async()=>{if(++calls<3)throw transient;return 'ok';},assertAbsent:async()=>{checks++;},pause:async()=>{pauses++;}}),'ok');
 assert.deepEqual([calls,checks,pauses],[3,2,2]);
 await assert.rejects(createWhenRoutable({create:async()=>{throw Error('nonretryable');},assertAbsent:async()=>{throw Error('must not retry');},pause:async()=>{}}),/nonretryable/);
 await assert.rejects(createWhenRoutable({create:async()=>{throw transient;},assertAbsent:async()=>{throw Error('resource appeared');},pause:async()=>{}}),/resource appeared/);
});

import {assertProxyOrigin,PROXY_NAME,PROXY_HOSTNAME} from './trading_replica_vpc_proxy.mjs';
test('dedicated proxy rejects elevated credentials and unexpected database/port',()=>{
 const good={host:'private-db',port:5432,user:'trading_replica_vpc',database:'mkety',password:'a'.repeat(64)};
 assert.doesNotThrow(()=>assertProxyOrigin(good));
 for(const patch of [{user:'postgres'},{database:'other'},{port:6432},{host:'a;evil'},{password:'wrong'}])assert.throws(()=>assertProxyOrigin({...good,...patch}));
 assert.equal(PROXY_NAME,'mkety-trading-replica-pgbouncer-vpc');assert.equal(PROXY_HOSTNAME,'trading-db-runtime.mkety.com');
});
