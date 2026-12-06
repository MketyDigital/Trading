// Separate irreversible retirement marker, NOT an acknowledgement. A retired
// epoch cannot be replayed or used as a verified standby until rebaselined.
export const RETIRED_HISTORY_CONSUMER='trading-d1-only-retired-history-v1';
export function retiredHistoryExistsSql(epoch){
 if(!Number.isSafeInteger(epoch)||epoch<1)throw Error('Invalid retirement epoch');
 return "EXISTS(SELECT 1 FROM trading_replication_checkpoints WHERE consumer='"+RETIRED_HISTORY_CONSUMER+"' AND direction='d1_to_postgres' AND authority_epoch="+epoch+")";
}
export async function readHistoryRetirement(db,epoch){
 return db.prepare("SELECT last_sequence AS retiredThrough,updated_at AS retiredAt FROM trading_replication_checkpoints WHERE consumer=? AND direction='d1_to_postgres' AND authority_epoch=?").bind(RETIRED_HISTORY_CONSUMER,epoch).first();
}
