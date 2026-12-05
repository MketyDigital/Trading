import {isIP} from 'node:net';

// PostgreSQL may report an IPv4 peer using the IPv4-mapped IPv6 notation.
// Accept only canonical RFC1918 IPv4 (including its exact mapped equivalent).
export function privateIpv4(value){
 if(typeof value!=='string')return null;
 let ip=value;
 if(isIP(ip)===6){
  const dotted=ip.match(/^::ffff:([0-9.]+)$/i);
  const hex=ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if(dotted)ip=dotted[1];
  else if(hex){const a=parseInt(hex[1],16),b=parseInt(hex[2],16);ip=[a>>8,a&255,b>>8,b&255].join('.');}
  else return null;
 }
 if(isIP(ip)!==4)return null;
 const [a,b]=ip.split('.').map(Number);
 return a===10||(a===192&&b===168)||(a===172&&b>=16&&b<=31)?ip:null;
}
export function inspectPrivateOrigin(row){
 const ip=privateIpv4(row?.ip);
 const checks={database:row?.database==='mkety',tls:row?.ssl===true,port:row?.port===5432||row?.port==='5432',privateIpv4:ip!==null};
 return {ok:Object.values(checks).every(Boolean),ip,checks};
}

// Resolve the Coolify-provided private database hostname exactly once. Refuse
// public, ambiguous or missing IPv4 rather than silently choosing a target.
export async function resolvePrivateOrigin(hostname,lookup){
 if(typeof hostname!=='string'||!hostname||typeof lookup!=='function')throw Error('private DNS input invalid');
 if(isIP(hostname)){
  const ip=privateIpv4(hostname);
  if(!ip)throw Error('private IPv4 required');
  return ip;
 }
 const rows=await lookup(hostname,{family:4,all:true,verbatim:true});
 if(!Array.isArray(rows)||!rows.length||rows.some(r=>r?.family!==4||!privateIpv4(r.address)))throw Error('private DNS resolution failed');
 const candidates=[...new Set(rows.map(r=>privateIpv4(r.address)))];
 if(candidates.length!==1)throw Error('private DNS result ambiguous');
 return candidates[0];
}
