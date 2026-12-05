import {createServer} from 'node:http';
import {lookup} from 'node:dns/promises';
import {resolvePrivateOrigin} from './private-origin.mjs';
const target=process.env.TARGET_HOST;
if(target!=='mkety-trading-replica-pgbouncer-vpc')throw Error('resolver target gate');
const server=createServer((req,res)=>{res.writeHead(req.url==='/health'?200:404).end();});
server.listen(3000,'0.0.0.0');
try{
 const ip=await resolvePrivateOrigin(target,lookup);
 console.log('TRADING_PROXY_PRIVATE_IPV4='+ip);
}catch{console.log('TRADING_PROXY_RESOLUTION_FAILED');}
