// Operation evidence is diagnostic UI data, not an execution or delivery lock.
 // Keep exceptional evidence; normal completed lifecycle notices duplicate domain rows.
const ROUTINE=Object.freeze({
 INGRESS:{source_event_accepted:['SUCCEEDED']},
 REPLAY:{duplicate_source_event:['SKIPPED']},
 AI_PROVIDER:{provider_attempt:['SUCCEEDED']},
 INTERPRETATION:{interpret_event:['SUCCEEDED']},
 BROKER_PLANNING:{plan_execution:['SUCCEEDED','SKIPPED']},
 DESTINATION:{deliver_destinations:['SUCCEEDED','SKIPPED']},
 MANAGEMENT:{management_command:['SKIPPED'],source_edit_management:['SKIPPED']},
});
const get=(row,snake,camel)=>row[snake]??row[camel];
export function isRedundantOperationNotice(row={}){
 const eventId=get(row,'trading_event_id','tradingEventId');
 if(typeof eventId!=='string'||!eventId.trim())return false;
 if(get(row,'error_code','errorCode')||get(row,'failure_class','failureClass')||row.retryable===true||row.retryable===1||row.retryable==='1')return false;
 if(get(row,'trade_account_id','tradeAccountId')||get(row,'position_group_id','positionGroupId')||get(row,'destination_id','destinationId')||get(row,'connector_id','connectorId'))return false;
 if(row.stage==='DESTINATION'){
  const d=row.details;
  if(d&&typeof d==='object'&&(Number(d.failed??0)!==0||Number(d.rejected??0)!==0||Number(d.blocked??0)!==0))return false;
 }
 const statuses=ROUTINE[row.stage]?.[row.operation];
 return Array.isArray(statuses)&&statuses.includes(row.status);
}
const routineSql=Object.entries(ROUTINE).flatMap(([stage,operations])=>Object.entries(operations).map(([operation,statuses])=>`(stage='${stage}' AND operation='${operation}' AND status IN (${statuses.map(status=>"'"+status+"'").join(',')}))`)).join(' OR ');
export const REDUNDANT_NOTICE_SQL = `trading_event_id IS NOT NULL AND length(trim(trading_event_id))>0
 AND COALESCE(error_code,'')='' AND COALESCE(failure_class,'')='' AND COALESCE(retryable,0)=0
 AND COALESCE(trade_account_id,'')='' AND COALESCE(position_group_id,'')='' AND COALESCE(destination_id,'')='' AND COALESCE(connector_id,'')=''
 AND (stage<>'DESTINATION' OR (COALESCE(json_extract(details,'$.failed'),0)=0 AND COALESCE(json_extract(details,'$.rejected'),0)=0 AND COALESCE(json_extract(details,'$.blocked'),0)=0))
 AND (${routineSql})`;
// Old diagnostic-only intermediate records: never expire authorization,
// connector/persistence evidence, broker execution or actual management changes.
// Only the cleanup query may use this rule; it also verifies the underlying
// signal, terminal delivery state and no active related trade.
export const AGED_DIAGNOSTIC_SQL=`stage IN ('INGRESS','REPLAY','AI_PROVIDER','INTERPRETATION','BROKER_PLANNING','DESTINATION')
 AND ((stage='INGRESS' AND operation='source_event_accepted')
 OR (stage='REPLAY' AND operation='duplicate_source_event')
 OR (stage='AI_PROVIDER' AND operation='provider_attempt')
 OR (stage='INTERPRETATION' AND operation='interpret_event')
 OR (stage='BROKER_PLANNING' AND operation='plan_execution')
 OR (stage='DESTINATION' AND operation='deliver_destinations'))
 AND status IN ('SUCCEEDED','SKIPPED','INFO')
 AND COALESCE(failure_class,'')='' AND COALESCE(retryable,0)=0
 AND COALESCE(trade_account_id,'')='' AND COALESCE(position_group_id,'')='' AND COALESCE(destination_id,'')='' AND COALESCE(connector_id,'')=''
 AND COALESCE(error_code,'')=''
 AND (stage<>'DESTINATION' OR (COALESCE(json_extract(details,'$.failed'),0)=0 AND COALESCE(json_extract(details,'$.rejected'),0)=0 AND COALESCE(json_extract(details,'$.blocked'),0)=0))`;

// Explicit no-action signals never reached the broker. This is distinct from
// an executable signal which failed planning, an outage, or disabled controls.
export const AGED_NO_ACTION_SQL=`stage='BROKER_EXECUTION' AND operation='execute_plan' AND status='BLOCKED'
 AND json_extract(details,'$.status')='NOT_EXECUTABLE'
 AND json_type(details,'$.accounts')='array' AND json_array_length(details,'$.accounts')=0
 AND json_extract(details,'$.failed')=0 AND json_extract(details,'$.succeeded')=0 AND json_extract(details,'$.blocked')=0
 AND COALESCE(error_code,'')='' AND COALESCE(failure_class,'')='' AND COALESCE(retryable,0)=0
 AND COALESCE(trade_account_id,'')='' AND COALESCE(position_group_id,'')='' AND COALESCE(destination_id,'')='' AND COALESCE(connector_id,'')=''
 AND EXISTS(SELECT 1 FROM trading_events e WHERE e.id=operation_journal.trading_event_id AND e.workspace_id=operation_journal.workspace_id AND e.processing_status='NO_ACTION')`;
