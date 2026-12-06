import {createHash} from 'node:crypto';
import {decodeReplicationPayloadJson} from './replication_payload_codec.js';
const MARKER='mkety-trading-journal:receipt:v1';
const digest=s=>createHash('sha256').update(s,'utf8').digest('hex');
export function makeJournalReceipt(stored){
 const raw=decodeReplicationPayloadJson(stored);
 const parsed=JSON.parse(raw);
 if(Array.isArray(parsed)&&parsed[0]===MARKER)throw Error('Already a receipt');
 return JSON.stringify([MARKER,digest(raw)]);
}
export function readJournalReceipt(stored){
 const parsed=JSON.parse(stored);
 if(!Array.isArray(parsed)||parsed[0]!==MARKER)return null;
 if(parsed.length!==2||typeof parsed[1]!=='string'||!/^[a-f0-9]{64}$/.test(parsed[1]))throw Error('Invalid journal receipt');
 return parsed[1];
}
export function receiptMatches(stored,original){
 const receipt=readJournalReceipt(stored);
 return receipt!==null&&receipt===digest(original);
}
export function assertNotJournalReceipt(stored){
 if(readJournalReceipt(stored)!==null)throw Error('Reserved journal receipt marker');
}
