import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

// Only the internal outbox storage encoding changes. The original JSON bytes,
// sequence, entity identity and idempotency key are restored for all readers.
export const JOURNAL_CODEC='mkety-trading-journal:gzip:v1';
const MAX_BYTES=2_000_000;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
function envelope(value){return Array.isArray(value)&&value[0]===JOURNAL_CODEC;}
export function decodeReplicationPayloadJson(stored){
 const parsed=JSON.parse(stored);
 if(!envelope(parsed))return stored;
 try{
  if(parsed.length!==4||!Number.isSafeInteger(parsed[1])||parsed[1]<1||parsed[1]>MAX_BYTES||! /^[a-f0-9]{64}$/.test(parsed[2])||typeof parsed[3]!=='string')throw Error('invalid envelope');
  const zipped=Buffer.from(parsed[3],'base64');
  if(zipped.toString('base64')!==parsed[3]||zipped.length>MAX_BYTES)throw Error('invalid encoding');
  const bytes=gunzipSync(zipped,{maxOutputLength:parsed[1]});
  if(bytes.length!==parsed[1]||hash(bytes)!==parsed[2])throw Error('invalid digest');
  const original=bytes.toString('utf8');
  if(!Buffer.from(original,'utf8').equals(bytes)||envelope(JSON.parse(original)))throw Error('invalid original payload');
  return original;
 }catch{throw Error('REPLICATION_PAYLOAD_CODEC_INVALID');}
}
export function compactReplicationPayloadJson(stored){
 const parsed=JSON.parse(stored);
 if(envelope(parsed)){decodeReplicationPayloadJson(stored);return stored;}
 // All current production outbox mutations are object payloads.
 // Preserve primitive and array payloads exactly; reserve the codec marker.
 if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return stored;
 const bytes=Buffer.from(stored,'utf8');
 if(bytes.length<512||bytes.length>MAX_BYTES)return stored;
 const compact=JSON.stringify([JOURNAL_CODEC,bytes.length,hash(bytes),gzipSync(bytes,{level:6}).toString('base64')]);
 // Avoid rewriting marginally smaller payloads, which may not save physical pages.
 if(Buffer.byteLength(compact)>bytes.length*0.8)return stored;
 if(decodeReplicationPayloadJson(compact)!==stored)throw Error('REPLICATION_PAYLOAD_ROUNDTRIP_FAILED');
 return compact;
}
export function assertUnencodedReplicationPayload(payloadJson){
 if(envelope(JSON.parse(payloadJson)))throw Error('Reserved replication payload codec marker');
}
