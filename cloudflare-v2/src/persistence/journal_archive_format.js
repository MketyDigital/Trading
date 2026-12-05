import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { Buffer } from 'node:buffer';
import { decodeReplicationPayloadJson } from './replication_payload_codec.js';

const MAX_BYTES=8*1024*1024;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
// Archive format is independent of live bindings. No D1 mutation is performed.
export function encodeJournalArchive(rows,{epoch,checkpoint}){
 if(!Number.isSafeInteger(epoch)||epoch<1||!Number.isSafeInteger(checkpoint)||checkpoint<1||!Array.isArray(rows)||!rows.length||rows.length>1000)throw Error('Invalid archive range');
 let last=Number(rows[0].sequence)-1;
 if(!Number.isSafeInteger(last)||last<0)throw Error('Invalid archive start');
 const normalized=rows.map(row=>{
  if(row.direction!=='d1_to_postgres'||Number(row.authorityEpoch)!==epoch||Number(row.sequence)!==last+1||Number(row.sequence)>checkpoint)throw Error('Archive must be contiguous and acknowledged');
  last++;
  for(const field of ['idempotencyKey','entityType','entityId','operation','payloadJson','createdAt'])if(typeof row[field]!=='string'||!row[field])throw Error('Invalid archive row');
  if(!['upsert','delete'].includes(row.operation))throw Error('Invalid archive operation');
  return {direction:row.direction,authorityEpoch:epoch,sequence:last,idempotencyKey:row.idempotencyKey,entityType:row.entityType,entityId:row.entityId,operation:row.operation,payloadJson:decodeReplicationPayloadJson(row.payloadJson),createdAt:row.createdAt};
 });
 const raw=Buffer.from(JSON.stringify(normalized),'utf8');
 if(raw.length>MAX_BYTES)throw Error('Archive byte limit exceeded');
 const bytes=gzipSync(raw);
 const manifest={version:1,epoch,first:normalized[0].sequence,last,count:normalized.length,rawBytes:raw.length,compressedBytes:bytes.length,sha256:sha(raw),objectSha256:sha(bytes)};
 const key='trading/journal/v1/epoch-'+epoch+'/'+manifest.first+'-'+last+'-'+manifest.objectSha256+'.json.gz';
 return {manifest,key,bytes};
}
export function verifyJournalArchive(bytes,manifest){
 if(manifest?.version!==1||!Number.isSafeInteger(manifest.rawBytes)||manifest.rawBytes<1||manifest.rawBytes>MAX_BYTES||bytes.length!==manifest.compressedBytes||sha(bytes)!==manifest.objectSha256)throw Error('Archive object integrity failure');
 const raw=gunzipSync(bytes,{maxOutputLength:manifest.rawBytes});
 if(raw.length!==manifest.rawBytes||sha(raw)!==manifest.sha256)throw Error('Archive content integrity failure');
 const rows=JSON.parse(raw.toString('utf8'));
 const rebuilt=encodeJournalArchive(rows,{epoch:manifest.epoch,checkpoint:manifest.last});
 for(const field of ['first','last','count','rawBytes','sha256'])if(rebuilt.manifest[field]!==manifest[field])throw Error('Archive manifest mismatch');
 return rows;
}
