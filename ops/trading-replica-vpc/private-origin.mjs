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
