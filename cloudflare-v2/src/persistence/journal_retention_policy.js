// Conservative classification only: never authorizes deletion or skips replay.
// A verified recovery point and preserved idempotency identities are separate gates.
export function classifyJournalRetention(row,{checkpoint,epoch,now=Date.now(),recoveryPointSequence=0,latestCursorSequence=null}={}){
 const seq=Number(row?.sequence);
 if(!Number.isSafeInteger(seq)||seq<1||!Number.isSafeInteger(checkpoint)||!Number.isSafeInteger(epoch)||epoch<1||row?.direction!=='d1_to_postgres'||Number(row.authorityEpoch)!==epoch||seq>checkpoint)return 'retain_unacknowledged';
 if(!Number.isSafeInteger(recoveryPointSequence)||seq>recoveryPointSequence)return 'retain_recovery_required';
 if(row.operation!=='upsert')return 'review';
 const created=Date.parse(row.createdAt);
 if(!Number.isFinite(created)||!Number.isFinite(now)||created>now||now-created<7*86400000)return 'retain_recent';
 let payload;try{payload=JSON.parse(row.payloadJson);}catch{return 'review';}
 if(row.entityType==='trading_ctrader_oauth_state'){
  const expires=Date.parse(payload?.expires_at);
  if(String(payload?.id)!==String(row.entityId)||!Number.isFinite(expires)||expires>now-7*86400000)return 'review';
  return 'discard_candidate';
 }
 if(row.entityType==='trading_recovery_cursor'&&String(payload?.cursor_key)===String(row.entityId)&&Number.isSafeInteger(latestCursorSequence)&&latestCursorSequence>seq&&latestCursorSequence<=checkpoint&&latestCursorSequence<=recoveryPointSequence)return 'discard_candidate';
 // Broker observation patches may contain distinct stop-loss or deal evidence.
 // Do not classify them as disposable solely by age or repeated entity identity.
 return 'review';
}
