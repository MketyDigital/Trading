import {retiredHistoryExistsSql} from './d1_history_retirement.js';
// Only these five domain-history tables may be mutated. All account, token,
// connection, workspace, route, configuration and runtime-control tables are excluded.
export const HISTORY_DAYS=5;
const old=column=>`julianday(${column}) IS NOT NULL AND julianday(${column})<julianday(?1)`;
const recent=column=>`(julianday(${column}) IS NULL OR julianday(${column})>=julianday(?1))`;
const unsettledDelivery=d=>`(${d}.status NOT IN ('SUCCEEDED','FAILED') OR COALESCE(${d}.failure_class,'') NOT IN ('','TERMINAL') OR ${d}.next_attempt_at IS NOT NULL OR ${d}.lease_expires_at IS NOT NULL)`;
const terminal="('CLOSED','CANCELLED','CANCELED','FAILED','SUPERSEDED')";
const linked=(g,e)=>`(${g}.source_event_id=${e}.id OR EXISTS(SELECT 1 FROM json_each(${g}.source_event_ids) j WHERE j.value=${e}.id OR j.value=${e}.external_event_id))`;
const eventProtected=e=>`(
 EXISTS(SELECT 1 FROM position_groups g WHERE g.workspace_id=${e}.workspace_id AND ${linked('g',e)})
 OR EXISTS(SELECT 1 FROM destination_deliveries d WHERE d.workspace_id=${e}.workspace_id AND d.trading_event_id=${e}.id AND (${unsettledDelivery('d')} OR ${recent('d.updated_at')}))
 OR EXISTS(SELECT 1 FROM trading_event_revisions r WHERE r.trading_event_id=${e}.id AND (${recent('r.received_at')} OR r.processing_status NOT IN ('READY','MANAGEMENT','NO_ACTION')))
 OR EXISTS(SELECT 1 FROM operation_journal o WHERE o.workspace_id=${e}.workspace_id AND o.trading_event_id=${e}.id AND (o.status IN ('RETRYABLE','UNCERTAIN') OR COALESCE(o.failure_class,'')='STATE_BINDING_PENDING'))
)`;
const auth="EXISTS(SELECT 1 FROM trading_storage_control WHERE singleton_id=1 AND active_authority='d1' AND authority_epoch=1 AND writes_fenced=0)";
const gate=auth+" AND "+retiredHistoryExistsSql(1);
export const RETENTION_STEPS=Object.freeze([
 {table:'operation_journal',action:'delete',where:`${old('observed_at')} AND status NOT IN ('RETRYABLE','UNCERTAIN') AND COALESCE(failure_class,'')<>'STATE_BINDING_PENDING' AND COALESCE(retryable,0)=0`},
 {table:'position_groups',action:'delete',where:`${old('position_groups.created_at')} AND ${old('position_groups.updated_at')} AND position_groups.status IN ${terminal}
 AND EXISTS(SELECT 1 FROM position_legs l WHERE l.position_group_id=position_groups.id)
 AND NOT EXISTS(SELECT 1 FROM position_legs l WHERE l.position_group_id=position_groups.id AND (l.status NOT IN ${terminal} OR ${recent('l.updated_at')} OR (l.closed_at IS NOT NULL AND ${recent('l.closed_at')}) OR (l.status='CLOSED' AND l.closed_at IS NULL AND COALESCE(l.last_broker_status,'')<>'CLOSURE_RECONCILED' AND substr(COALESCE(l.failure_code,''),1,14)<>'OWNER_RETIRED:')))
 AND NOT EXISTS(SELECT 1 FROM destination_deliveries d WHERE d.workspace_id=position_groups.workspace_id AND ${unsettledDelivery('d')} AND (d.trading_event_id=position_groups.source_event_id OR EXISTS(SELECT 1 FROM json_each(position_groups.source_event_ids) j WHERE j.value=d.trading_event_id) OR (d.destination_type IN ('mt5','ctrader','trade_account') AND (d.destination_ref IS NULL OR d.destination_ref=position_groups.trade_account_id OR d.trading_event_id IS NULL))))
 AND NOT EXISTS(SELECT 1 FROM operation_journal o WHERE o.position_group_id=position_groups.id AND (o.status IN ('RETRYABLE','UNCERTAIN') OR COALESCE(o.failure_class,'')='STATE_BINDING_PENDING'))`},
 {table:'trading_events',action:'update',set:"raw_text=NULL,structured_payload='{}',thread='{}',metadata='{}',canonical_intent=NULL,error_code=NULL,processing_status='RETIRED'",where:`${old('trading_events.received_at')} AND ${old('trading_events.created_at')} AND (trading_events.occurred_at IS NULL OR ${old('trading_events.occurred_at')}) AND trading_events.processing_status IN ('READY','MANAGEMENT','NO_ACTION') AND NOT ${eventProtected('trading_events')}`},
 {table:'trading_event_revisions',action:'delete',where:`${old('trading_event_revisions.received_at')} AND ${old('trading_event_revisions.created_at')} AND EXISTS(SELECT 1 FROM trading_events e WHERE e.id=trading_event_revisions.trading_event_id AND e.workspace_id=trading_event_revisions.workspace_id AND e.processing_status='RETIRED')`},
 {table:'destination_deliveries',action:'update',set:'request_payload=NULL,response_payload=NULL',where:`${old('destination_deliveries.updated_at')} AND NOT ${unsettledDelivery('destination_deliveries')} AND (request_payload IS NOT NULL OR response_payload IS NOT NULL) AND EXISTS(SELECT 1 FROM trading_events e WHERE e.id=destination_deliveries.trading_event_id AND e.workspace_id=destination_deliveries.workspace_id AND e.processing_status='RETIRED')`},
]);
export function historyMutationSql(step){
 if(!RETENTION_STEPS.includes(step))throw Error('Unapproved history retention step');
 return (step.action==='delete'?'DELETE FROM '+step.table:'UPDATE '+step.table+' SET '+step.set)+' WHERE rowid>?2 AND rowid<=?3 AND ('+step.where+') AND '+gate;
}
export function historyCandidateSql(step){
 if(!RETENTION_STEPS.includes(step))throw Error('Unapproved history retention step');
 return 'SELECT COUNT(*) AS n FROM '+step.table+' WHERE rowid>?2 AND rowid<=?3 AND ('+step.where+')';
}
