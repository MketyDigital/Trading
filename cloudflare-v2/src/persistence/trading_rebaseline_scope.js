// Only current Trading domain tables, never the replication journal or other schemas.
export const REBASELINE_TABLES=Object.freeze([
 'workspaces','signal_routes','vip_members','bank_deposits','signal_logs',
 'trading_workspace_access','source_connections','trading_events','destination_deliveries',
 'trading_workspace_memberships','trading_workspace_hostnames','trading_access_codes',
 'trading_access_code_redemptions','trading_destination_templates','trading_ctrader_oauth_states',
 'trading_ingress_collectors','source_feeds','trading_destination_connections','trading_event_revisions',
 'orphan_signal_recovery_cursors','ai_providers','trade_accounts','position_groups','position_legs',
 'trading_destinations','source_destination_routes','operation_journal','trading_runtime_controls',
 'trading_account_followers'
]);
export const REBASELINE_METADATA=Object.freeze(['trading_storage_control','trading_replication_counters','trading_replication_checkpoints']);
export function rebaselineTargetTable(name){
 if(!REBASELINE_TABLES.includes(name))throw Error('Unapproved Trading baseline table');
 return name==='trading_runtime_controls'?'runtime_controls':name;
}
export function buildRebaselinePreflight({tables,control,counter,checkpoint,counts}){
 if(!Array.isArray(tables)||new Set(tables).size!==tables.length||!REBASELINE_TABLES.every(t=>tables.includes(t))||!REBASELINE_METADATA.every(t=>tables.includes(t)))throw Error('Incomplete Trading source schema');
 if(control?.active_authority!=='d1'||Number(control.authority_epoch)!==1||Number(control.writes_fenced)!==0)throw Error('Unexpected live storage authority');
 if(counter?.direction!=='d1_to_postgres'||Number(counter.authority_epoch)!==1||!Number.isSafeInteger(Number(counter.last_sequence))||Number(counter.last_sequence)<0)throw Error('Invalid source watermark');
 if(checkpoint?.consumer!=='trading-passive-replica-v1'||checkpoint?.direction!=='d1_to_postgres'||Number(checkpoint.authority_epoch)!==1)throw Error('Unexpected replica checkpoint');
 const source=Number(counter.last_sequence),applied=Number(checkpoint.last_sequence);
 if(!Number.isSafeInteger(applied)||applied<0||applied>source)throw Error('Invalid checkpoint');
 if(!counts||Object.keys(counts).length!==REBASELINE_TABLES.length||REBASELINE_TABLES.some(t=>!Object.hasOwn(counts,t)||!Number.isSafeInteger(counts[t])||counts[t]<0))throw Error('Incomplete domain counts');
 return {mode:'read-only-preflight',authorityEpoch:1,sourceSequence:source,appliedSequence:applied,unacknowledged:source-applied,domainTables:REBASELINE_TABLES.length,domainRows:Object.values(counts).reduce((a,b)=>a+b,0),counts,excludedJournal:true,parityVerified:false,cleanupAuthorized:false};
}
