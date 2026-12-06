// These notices duplicate authoritative signal records and replay/delivery guards.
 // Never suppress failures, retries, broker actions, authorization, or unknown operations.
export function isRedundantOperationNotice(row={}){
 const eventId=row.trading_event_id??row.tradingEventId;
 if(typeof eventId!=='string'||!eventId.trim())return false;
 if((row.error_code??row.errorCode)||(row.failure_class??row.failureClass)||row.retryable===true||row.retryable===1)return false;
 if((row.trade_account_id??row.tradeAccountId)||(row.position_group_id??row.positionGroupId)||(row.destination_id??row.destinationId)||(row.connector_id??row.connectorId))return false;
 return (row.stage==='INGRESS'&&row.operation==='source_event_accepted'&&row.status==='SUCCEEDED')
   ||(row.stage==='REPLAY'&&row.operation==='duplicate_source_event'&&row.status==='SKIPPED');
}
export const REDUNDANT_NOTICE_SQL = `trading_event_id IS NOT NULL AND length(trim(trading_event_id))>0
 AND COALESCE(error_code,'')='' AND COALESCE(failure_class,'')='' AND COALESCE(retryable,0)=0
 AND COALESCE(trade_account_id,'')='' AND COALESCE(position_group_id,'')='' AND COALESCE(destination_id,'')='' AND COALESCE(connector_id,'')=''
 AND ((stage='INGRESS' AND operation='source_event_accepted' AND status='SUCCEEDED')
 OR (stage='REPLAY' AND operation='duplicate_source_event' AND status='SKIPPED'))`;
