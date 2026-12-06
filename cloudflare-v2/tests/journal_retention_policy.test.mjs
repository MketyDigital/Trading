import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyJournalRetention as classify} from '../src/persistence/journal_retention_policy.js';
const row={direction:'d1_to_postgres',authorityEpoch:1,sequence:2,operation:'upsert',entityType:'trading_recovery_cursor',entityId:'cursor',createdAt:'2026-11-01',payloadJson:'{"cursor_key":"cursor"}'};
const opts={checkpoint:10,epoch:1,recoveryPointSequence:10,latestCursorSequence:3,now:Date.parse('2026-12-06')};
test('only acknowledged, recovery-covered, old superseded cursors qualify for discard review',()=>{
 assert.equal(classify(row,opts),'discard_candidate');
 assert.equal(classify(row,{...opts,checkpoint:1}),'retain_unacknowledged');
 assert.equal(classify(row,{...opts,recoveryPointSequence:1}),'retain_recovery_required');
 assert.equal(classify(row,{...opts,latestCursorSequence:2}),'review');
 assert.equal(classify(row,{...opts,latestCursorSequence:11}),'review');
 assert.equal(classify({...row,createdAt:'2026-12-05'},opts),'retain_recent');
});
test('expired OAuth payload candidates need no archive; current and unknown data are protected',()=>{
 const oauth={...row,entityType:'trading_ctrader_oauth_state',entityId:'a',payloadJson:'{"id":"a","expires_at":"2026-11-02"}'};
 assert.equal(classify(oauth,opts),'discard_candidate');
 assert.equal(classify({...oauth,payloadJson:'{"id":"a","expires_at":"2026-12-07"}'},opts),'review');
 for(const entityType of ['trade_state_group','trade_state_broker_observation','operation_journal_entry','destination_delivery','unknown'])assert.equal(classify({...row,entityType},opts),'review');
});
