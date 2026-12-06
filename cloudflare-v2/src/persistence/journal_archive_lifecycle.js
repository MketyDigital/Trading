import { encodeJournalArchive, verifyJournalArchive } from './journal_archive_format.js';
import { Buffer } from 'node:buffer';

// Explicitly invoked maintenance primitive, never a trading hot-path dependency.
// Caller must supply durable manifest storage and a private bucket. No source
// deletion is exposed here. A failure is retried by a later bounded invocation.
export async function archiveAcknowledgedBatch({rows,epoch,checkpoint,bucket,manifests}){
 if(!bucket?.put||!bucket?.get||!manifests?.find||!manifests?.recordVerified||!manifests?.reserve)throw Error('Archive dependencies missing');
 const archive=encodeJournalArchive(rows,{epoch,checkpoint});
 const identity={key:archive.key,...archive.manifest};
 const existing=await manifests.find(identity.key);
 if(existing){
  for(const [key,value] of Object.entries(identity))if(existing[key]!==value)throw Error('Archive manifest conflict');
  if(existing.verified!==true)throw Error('Archive verification incomplete');
  return {status:'already_verified',...identity,puts:0,gets:0};
 }
 if(!await manifests.reserve())throw Error('Daily archive request budget exhausted');
 // Conditional creation prevents duplicate object writes on interrupted runs.
 // An existing object is never overwritten, even if its bytes are corrupt.
 await bucket.put(archive.key,archive.bytes,{onlyIf:{etagDoesNotMatch:'*'},httpMetadata:{contentType:'application/gzip'}});
 const object=await bucket.get(archive.key);
 if(!object||typeof object.arrayBuffer!=='function')throw Error('Archive object unavailable');
 if(object.size!==archive.manifest.compressedBytes)throw Error('Archive object size mismatch');
 verifyJournalArchive(Buffer.from(await object.arrayBuffer()),archive.manifest);
 await manifests.recordVerified({...identity,verified:true});
 return {status:'verified',...identity,puts:1,gets:1};
}
