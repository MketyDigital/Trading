import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {executeCompactAuthorityHandoff,verifyCompactPostgresHandoff} from '../src/persistence/trading_compact_authority_handoff.js';
import {RETIRED_HISTORY_CONSUMER} from '../src/persistence/d1_history_retirement.js';
import {runCompactReverseCycle,runCompactStandbyCycle,createCompactStandbyRuntime} from '../src/persistence/trading_compact_standby_runtime.js';
import {installD1StandbyCapture,runD1StandbyBootstrapStep,verifyD1StandbyCandidatePage} from '../src/persistence/trading_standby_bootstrap.js';
import {syncD1StandbyBatch,syncPostgresStandbyBatch,seedD1StandbyTable,verifyD1StandbyParityPage} from '../src/persistence/trading_standby_transfer.js';
import { randomUUID,randomBytes } from 'node:crypto';
import {provisionReplicaRole} from '../../ops/trading-replica-vpc/role.mjs';
import {prepareTradingStandbyTarget} from '../src/persistence/trading_standby_target_install.js';
import { d1DirtyCaptureDDL,postgresDirtyCaptureDDL, acknowledgePostgresDirty } from '../src/persistence/trading_dirty_keys.js';
import { createPostgresTradingDatabase } from '../src/persistence/postgres_database.js';
import { createTradingTradeStatePersistence } from '../src/persistence/trading_trade_state_repository.js';
import { groupToPersistenceRows } from '../src/persistence/trade_state_mapping.js';
import { applyTradingTradeStateReplicationEvent } from '../src/persistence/trading_trade_state_replication.js';

const url=process.env.TRADING_TEST_POSTGRES_URL;
test('real disposable PostgreSQL: authority, JSON/array types, versioned closure and replica observation', {skip:!url},async()=>{
  const parsed=new URL(url);
  assert.equal(parsed.protocol,'postgresql:');
  assert.equal(parsed.hostname,'127.0.0.1');
  assert.equal(parsed.username,'trading_ci');
  assert.equal(parsed.pathname,'/trading_ci');
  const db=await createPostgresTradingDatabase({connectionString:url});
  try{
    // Never use an existing schema or any deployed credentials.
    await db.query('CREATE ROLE trading_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT');
    await db.query('CREATE SCHEMA trading_storage AUTHORIZATION trading_owner');
    await db.query('SET ROLE trading_owner');
    const dir=new URL('../db/postgres-migrations/',import.meta.url);
    for(const file of readdirSync(dir).filter(x=>x.endsWith('.sql')).sort())await db.query(readFileSync(new URL(file,dir),'utf8'));
    await db.query('CREATE TABLE trading_storage.schema_migrations(version text PRIMARY KEY)');
    await db.query('RESET ROLE');
    await db.query("UPDATE trading_storage.authority_control SET active_authority='postgres',writes_fenced=false WHERE singleton_id=1");
    await db.query("UPDATE trading_storage.runtime_controls SET enabled=true WHERE control_key<>'live_broker_execution_enabled'");
    const workspaceId=randomUUID(),tradeAccountId=randomUUID();
    await db.query('INSERT INTO trading_storage.trading_workspace_access(id) VALUES($1)',[workspaceId]);
    await db.query("INSERT INTO trading_storage.trade_accounts(id,workspace_id,account_label,platform,account_id,environment,server_name) VALUES($1,$2,'Test','mt5','123','demo','Demo')",[tradeAccountId,workspaceId]);
    const authority={kind:'postgres',authorityEpoch:1};
    const store=createTradingTradeStatePersistence({authority,postgresDatabase:db});
    const at=Date.now();
    const group={id:'group-ci',workspaceId,tradeAccountId,symbol:'EURUSD',side:'BUY',orderType:'MARKET',status:'OPEN',createdAt:at-10000,updatedAt:at-1000,
      sourceEventIds:['source-event-1'],entry:{kind:'MARKET'},legs:[{legId:'leg-ci',targetIndex:1,status:'OPEN',lots:0.02,executedLots:0.02,brokerPositionId:'position-ci',stopLoss:1.1,brokerDealIds:['entry']}]};
    await store.saveGroup(group);
    assert.equal(await store.hasSourceEventGroup(workspaceId,randomUUID(),'source-event-1'),true);
    assert.deepEqual((await store.loadGroup(workspaceId,group.id)).legs[0].brokerDealIds,['entry']);
    const initial=await store.loadGroupForRepair(workspaceId,group.id);
    await store.recordBrokerObservation(workspaceId,group.id,'leg-ci',{observedAt:at,status:'PROTECTION_SYNCED',stopLoss:1.11,takeProfit:null,dealIds:['entry']});
    const close=g=>({...g,status:'CLOSED',updatedAt:at+1000,legs:[{...g.legs[0],status:'CLOSED',lots:0,closedAt:at+1000,lastBrokerObservedAt:at+1000,lastBrokerStatus:'CLOSURE_RECONCILED',lastBrokerSourceVersion:'FULL_BROKER_CLOSE_EVIDENCE',brokerDealIds:['entry','exit']}]});
    await assert.rejects(store.saveGroup(close(initial.group),{expectedVersion:initial.version}),/TRADE_STATE_REPAIR_VERSION_CONFLICT/);
    const proof={positionId:'position-ci',accountId:'123',serverName:'Demo',environment:'demo',isLive:false,isOpen:false,initialLots:0.02,closedLots:0.02,deals:[{dealId:'exit',positionId:'position-ci',lots:0.02,entry:'OUT',reason:'SL'}]};
    const current=await store.loadGroupForRepair(workspaceId,group.id);
    assert.equal(Number(current.group.legs[0].stopLoss),1.11);
    assert.equal((await store.checkOnlineBrokerClosureEligibility(workspaceId,group.id,'leg-ci',tradeAccountId,'position-ci',proof)).eligible,true);
    await store.saveGroup(close(current.group),{expectedVersion:current.version,onlineRepair:{legId:'leg-ci',brokerPositionId:'position-ci',snapshot:proof}});
    const saved=await store.loadGroup(workspaceId,group.id);
    assert.equal(saved.status,'CLOSED');assert.deepEqual(saved.legs[0].brokerDealIds,['entry','exit']);
    await assert.rejects(store.saveGroup(group),/RECONCILED_TERMINAL_LEG_CONFLICT/);
    // Owner-confirmed retirement uses the same actual PostgreSQL schema,
    // including nullable observation metadata on a historical pending order.
    const oldGroup={...group,id:'owner-old',status:'PENDING',legs:[{...group.legs[0],legId:'owner-order',status:'PENDING',brokerPositionId:null,brokerOrderId:'old-order',brokerDealIds:[],lastBrokerObservedAt:undefined}]};
    await store.saveGroup(oldGroup);
    const oldVersion=await store.loadGroupForRepair(workspaceId,oldGroup.id);
    const retired={...oldVersion.group,status:'CLOSED',updatedAt:at+3000,legs:oldVersion.group.legs.map(l=>({...l,status:'CANCELLED',lots:0,lifecycleTrackingEnabled:false,failureCode:'OWNER_RETIRED:'}))};
    await store.saveGroup(retired,{expectedVersion:oldVersion.version,ownerRetirement:true});
    await assert.rejects(store.saveGroup(oldGroup),/RECONCILED_TERMINAL_LEG_CONFLICT/);
    const ownerSaved=await store.loadGroup(workspaceId,oldGroup.id);
    assert.equal(ownerSaved.legs[0].brokerOrderId,'old-order');
    assert.equal(ownerSaved.legs[0].status,'CANCELLED');
    assert.equal(ownerSaved.legs[0].closedAt,undefined);
    await store.saveGroup({...ownerSaved,updatedAt:at+4000});
    // The passive replica must preserve JSON array types, not JSON strings.
    await db.query("UPDATE trading_storage.authority_control SET active_authority='d1',authority_epoch=2,writes_fenced=true WHERE singleton_id=1");
    const replicaGroup={...group,id:'replica-group',legs:[{...group.legs[0],legId:'replica-leg',brokerPositionId:'replica-position'}]};
    const mapped=groupToPersistenceRows(replicaGroup);
    const targetAuthority={kind:'postgres',authorityEpoch:2};
    await applyTradingTradeStateReplicationEvent({direction:'d1_to_postgres',authorityEpoch:2,entityType:'trade_state_group',entityId:workspaceId+':replica-group',operation:'upsert',payload:mapped},{targetAuthority,postgresDatabase:db});
    await applyTradingTradeStateReplicationEvent({direction:'d1_to_postgres',authorityEpoch:2,entityType:'trade_state_broker_observation',entityId:workspaceId+':replica-group:replica-leg',operation:'upsert',payload:{workspace_id:workspaceId,runtime_group_id:'replica-group',runtime_leg_id:'replica-leg',patch:{last_broker_observed_at:new Date(at+2000).toISOString(),last_broker_status:'ACTIVITY_CONFIRMED',broker_deal_ids:['exit-replica'],stop_loss:1.12}}},{targetAuthority,postgresDatabase:db});
    const row=(await db.query("SELECT broker_deal_ids,jsonb_typeof(broker_deal_ids) AS kind,stop_loss FROM trading_storage.position_legs WHERE runtime_leg_id='replica-leg'")).rows[0];
    assert.equal(row.kind,'array');assert.deepEqual(row.broker_deal_ids,['exit-replica']);assert.equal(Number(row.stop_loss),1.12);
    // Candidate reverse capture is tested only in this disposable database.
    await db.query('SET ROLE trading_owner');
    for(const ddl of postgresDirtyCaptureDDL())await db.query(ddl);
    await db.query('RESET ROLE');
    await db.query("UPDATE trading_storage.trading_workspace_access SET display_name='passive' WHERE id=$1",[workspaceId]);
    assert.equal(Number((await db.query('SELECT COUNT(*) n FROM trading_storage.standby_dirty_keys')).rows[0].n),0);
    await db.query("UPDATE trading_storage.authority_control SET active_authority='postgres',authority_epoch=3,writes_fenced=false WHERE singleton_id=1");
    await db.query("UPDATE trading_storage.trading_workspace_access SET display_name='first' WHERE id=$1",[workspaceId]);
    const pending=async()=> (await db.query('SELECT authority_epoch::integer AS "authorityEpoch",table_name AS "tableName",row_key AS "rowKey",change_token AS "changeToken" FROM trading_storage.standby_dirty_keys WHERE row_key=$1',[workspaceId])).rows[0];
    const first=await pending();
    await db.query("UPDATE trading_storage.trading_workspace_access SET display_name='latest' WHERE id=$1",[workspaceId]);
    assert.notEqual((await pending()).changeToken,first.changeToken);
    assert.equal(await acknowledgePostgresDirty((sql,args)=>db.query(sql,args),first),false);
    assert.equal(await acknowledgePostgresDirty((sql,args)=>db.query(sql,args),await pending()),true);
    assert.equal(await pending(),undefined);
    const sqlite=new DatabaseSync(':memory:');
    try{
      const dir=new URL('../db/d1-migrations/',import.meta.url);
      for(const file of readdirSync(dir).filter(x=>x.endsWith('.sql')).sort())sqlite.exec(readFileSync(new URL(file,dir),'utf8'));
      sqlite.exec('PRAGMA foreign_keys=ON');for(const ddl of d1DirtyCaptureDDL())sqlite.exec(ddl);
      const adapter={prepare(sql){return{sql,args:[],bind(...args){return{sql,args,first:async()=>sqlite.prepare(sql).get(...args)??null,all:async()=>({success:true,results:sqlite.prepare(sql).all(...args)}),run:async()=>({success:true,meta:{changes:Number(sqlite.prepare(sql).run(...args).changes)}})}},first:async()=>sqlite.prepare(sql).get()??null,all:async()=>({success:true,results:sqlite.prepare(sql).all()})}},async batch(stmts){sqlite.exec('BEGIN');try{const results=stmts.map(({sql,args})=>{const stmt=sqlite.prepare(sql);if(/^SELECT/i.test(sql))return{success:true,results:stmt.all(...args)};return{success:true,meta:{changes:Number(stmt.run(...args).changes)}}});sqlite.exec('COMMIT');return results;}catch(e){sqlite.exec('ROLLBACK');throw e;}}};
      // PG -> D1: use a genuine workspace row and existing schema definitions.
      sqlite.exec("UPDATE trading_storage_control SET active_authority='postgres',authority_epoch=3,writes_fenced=1");
      await db.query("UPDATE trading_storage.trading_workspace_access SET display_name='reverse synced' WHERE id=$1",[workspaceId]);
      assert.deepEqual(await syncPostgresStandbyBatch({db:adapter,postgresDatabase:db,authorityEpoch:3}),{selected:1,acknowledged:1});
      assert.equal(sqlite.prepare('SELECT display_name FROM trading_workspace_access WHERE id=?').get(workspaceId).display_name,'reverse synced');
      // D1 -> PG in a higher epoch; all writes must stay fenced on PG.
      await db.query("UPDATE trading_storage.authority_control SET active_authority='d1',authority_epoch=4,writes_fenced=true WHERE singleton_id=1");
      sqlite.exec("UPDATE trading_storage_control SET active_authority='d1',authority_epoch=4,writes_fenced=0");
      sqlite.prepare("UPDATE trading_workspace_access SET display_name=? WHERE id=?").run('forward synced',workspaceId);
      assert.deepEqual(await syncD1StandbyBatch({db:adapter,postgresDatabase:db,authorityEpoch:4}),{selected:1,acknowledged:1});
      assert.equal((await db.query('SELECT display_name FROM trading_storage.trading_workspace_access WHERE id=$1',[workspaceId])).rows[0].display_name,'forward synced');
      assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM trading_standby_dirty_keys').get().n,0);
      assert.equal(Number((await db.query('SELECT COUNT(*) n FROM trading_storage.standby_dirty_keys')).rows[0].n),0);
      await assert.rejects(()=>syncPostgresStandbyBatch({db:adapter,postgresDatabase:db,authorityEpoch:3}),/authority mismatch/);
      // Existing target-only row and unchanged source row are both discovered
      // by baseline seeding, without retaining a snapshot or event history.
      const extra=randomUUID();
      await db.query('INSERT INTO trading_storage.trading_workspace_access(id) VALUES($1)',[extra]);
      const seed=await seedD1StandbyTable({db:adapter,postgresDatabase:db,authorityEpoch:4,table:'trading_workspace_access'});
      assert.equal(seed.selected,2);
      assert.equal(seed.sourceDone,true);assert.equal(seed.targetDone,true);
      await assert.rejects(()=>verifyD1StandbyParityPage({db:adapter,postgresDatabase:db,authorityEpoch:4,table:'trading_workspace_access'}),/parity row count mismatch/);
      assert.deepEqual(await syncD1StandbyBatch({db:adapter,postgresDatabase:db,authorityEpoch:4}),{selected:2,acknowledged:2});
      assert.equal((await verifyD1StandbyParityPage({db:adapter,postgresDatabase:db,authorityEpoch:4,table:'trading_workspace_access'})).count,1);
      const connectionId=randomUUID();
      sqlite.prepare("INSERT INTO source_connections(id,workspace_id,source_type,source_instance_id,secret_ciphertext,source_family,provider_type) VALUES(?,?, 'telegram','test-source','ciphertext-test-only','telegram','external_mtproto')").run(connectionId,workspaceId);
      for(const external of ['first','second'])sqlite.prepare("INSERT INTO trading_events(id,workspace_id,source_connection_id,external_event_id,source_type,raw_text,processing_status) VALUES(?,?,?,?,'telegram','test signal','READY')").run(randomUUID(),workspaceId,connectionId,external);
      // Legacy replay generated a different UUID for the same logical trade.
      const oldGroup=randomUUID(),newGroup=randomUUID(),oldLeg=randomUUID(),newLeg=randomUUID();
      await db.query("INSERT INTO trading_storage.position_groups(id,workspace_id,canonical_symbol,side,order_type,runtime_group_id) VALUES($1,$2,'EURUSD','BUY','MARKET','same-logical-trade')",[oldGroup,workspaceId]);
      await db.query("INSERT INTO trading_storage.position_legs(id,workspace_id,position_group_id,target_index,lots,runtime_leg_id) VALUES($1,$2,$3,1,0.1,'same-leg')",[oldLeg,workspaceId,oldGroup]);
      sqlite.prepare("INSERT INTO position_groups(id,workspace_id,canonical_symbol,side,order_type,runtime_group_id) VALUES(?,?,'EURUSD','BUY','MARKET','same-logical-trade')").run(newGroup,workspaceId);
      sqlite.prepare("INSERT INTO position_legs(id,workspace_id,position_group_id,target_index,lots,runtime_leg_id) VALUES(?,?,?,1,0.1,'same-leg')").run(newLeg,workspaceId,newGroup);
      const initial=await installD1StandbyCapture({db:adapter,authorityEpoch:4});
      assert.equal(initial.installed,true);
      let phase='seed';
      for(let i=0;i<100&&phase!=='candidate';i++){
        const step=await runD1StandbyBootstrapStep({db:adapter,postgresDatabase:db,authorityEpoch:4});
        phase=step.phase;assert.equal(step.promotionReady,false);
      }
      assert.equal(phase,'candidate');
      assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM trading_standby_dirty_keys').get().n,0);
      assert.equal((await verifyD1StandbyCandidatePage({db:adapter,postgresDatabase:db,authorityEpoch:4,table:'trading_workspace_access'})).count,1);
      assert.equal(Number((await db.query('SELECT COUNT(*) n FROM trading_storage.position_groups')).rows[0].n),1);
      assert.equal((await db.query('SELECT id FROM trading_storage.position_groups')).rows[0].id,newGroup);
      assert.equal((await db.query('SELECT id FROM trading_storage.position_legs')).rows[0].id,newLeg);
      assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM position_groups').get().n,1);
      assert.equal((await verifyD1StandbyCandidatePage({db:adapter,postgresDatabase:db,authorityEpoch:4,table:'position_groups'})).count,1);
      assert.equal((await verifyD1StandbyCandidatePage({db:adapter,postgresDatabase:db,authorityEpoch:4,table:'trading_events'})).count,2);
      await installD1StandbyCapture({db:adapter,authorityEpoch:4});
      assert.equal(sqlite.prepare('SELECT phase FROM trading_standby_bootstrap WHERE authority_epoch=4').get().phase,'candidate');
      sqlite.prepare('UPDATE trading_workspace_access SET display_name=? WHERE id=?').run('continuous sync',workspaceId);
      const cycle=await runCompactStandbyCycle({db:adapter,postgresDatabase:db,authorityEpoch:4,maxSteps:2});
      assert.equal(cycle.ok,true);assert.equal(cycle.phase,'candidate');assert.equal(cycle.acknowledged,1);assert.equal(cycle.pending,0);assert.equal(cycle.promotionReady,false);
      const idle=await runCompactStandbyCycle({db:adapter,postgresDatabase:db,authorityEpoch:4,maxSteps:2});
      assert.equal(idle.steps,1);assert.equal(idle.acknowledged,0);
      assert.throws(()=>createCompactStandbyRuntime({TRADING_COMPACT_STANDBY_ENABLED:'false'},{authority:{kind:'d1',authorityEpoch:4}}),/explicit enablement/);
      const blocked=createCompactStandbyRuntime({DB:adapter,TRADING_COMPACT_STANDBY_ENABLED:'true'},{authority:{kind:'d1',authorityEpoch:3},postgresDatabase:db});
      assert.equal((await blocked.run()).ok,false);
      // Execute the actual administrative handoff on disposable databases.
      // The booleans represent simulated drained ingress/broker conditions only.
      const evidence={ingressPaused:true,consumersPaused:true,inFlightDrained:true,uncertainBrokerOperationsReconciled:true,replicationCaughtUp:true,parityVerified:true,liveExecutionDisabled:true};
      const handoff={db:adapter,postgresAdmin:db,current:'d1',target:'postgres',authorityEpoch:4,evidence,expectedDatabase:'trading_ci'};
      await assert.rejects(()=>executeCompactAuthorityHandoff({...handoff,evidence:{...evidence,inFlightDrained:false}}),/required evidence/);
      sqlite.prepare('UPDATE trading_workspace_access SET display_name=? WHERE id=?').run('pending handoff',workspaceId);
      await assert.rejects(()=>executeCompactAuthorityHandoff(handoff),/CHECK constraint/);
      assert.equal(sqlite.prepare('SELECT writes_fenced FROM trading_storage_control').get().writes_fenced,0);
      assert.equal((await db.query('SELECT writes_fenced FROM trading_storage.authority_control')).rows[0].writes_fenced,true);
      await runCompactStandbyCycle({db:adapter,postgresDatabase:db,authorityEpoch:4,maxSteps:2});
      const unresolved=randomUUID();
      sqlite.prepare("INSERT INTO destination_deliveries(id,workspace_id,destination_type,idempotency_key,status) VALUES(?,?,'broker','unresolved-handoff','PENDING')").run(unresolved,workspaceId);
      await runCompactStandbyCycle({db:adapter,postgresDatabase:db,authorityEpoch:4,maxSteps:2});
      await assert.rejects(()=>executeCompactAuthorityHandoff(handoff),/Unsettled broker or destination delivery/);
      assert.equal(sqlite.prepare('SELECT writes_fenced FROM trading_storage_control').get().writes_fenced,0);
      sqlite.prepare("UPDATE destination_deliveries SET status='UNCERTAIN' WHERE id=?").run(unresolved);
      await runCompactStandbyCycle({db:adapter,postgresDatabase:db,authorityEpoch:4,maxSteps:2});
      await assert.rejects(()=>executeCompactAuthorityHandoff(handoff),/Unsettled broker or destination delivery/);
      sqlite.prepare("UPDATE destination_deliveries SET status='RETRYABLE',failure_class='RETRYABLE',next_attempt_at='2030-01-01T00:00:00.000Z' WHERE id=?").run(unresolved);
      await runCompactStandbyCycle({db:adapter,postgresDatabase:db,authorityEpoch:4,maxSteps:2});
      assert.deepEqual(await executeCompactAuthorityHandoff(handoff),{activeAuthority:'postgres',authorityEpoch:5,consumersResumed:false});
      await verifyCompactPostgresHandoff(adapter,5);
      await assert.rejects(()=>verifyCompactPostgresHandoff(adapter,4),/fence not established/);
      await db.query("UPDATE trading_storage.trading_workspace_access SET display_name='compact reverse cycle' WHERE id=$1",[workspaceId]);
      const reverse=await runCompactReverseCycle({db:adapter,postgresDatabase:db,authorityEpoch:5,maxSteps:2});
      assert.equal(reverse.acknowledged,1);assert.equal(reverse.pending,0);assert.equal(reverse.promotionReady,false);
      assert.equal(sqlite.prepare('SELECT display_name FROM trading_workspace_access WHERE id=?').get(workspaceId).display_name,'compact reverse cycle');
      const returnPlan={...handoff,current:'postgres',target:'d1',authorityEpoch:5};
      await db.query("UPDATE trading_storage.trading_workspace_access SET display_name='pending return' WHERE id=$1",[workspaceId]);
      await assert.rejects(()=>executeCompactAuthorityHandoff(returnPlan),/compact queue not empty/);
      assert.equal((await db.query('SELECT writes_fenced FROM trading_storage.authority_control')).rows[0].writes_fenced,false);
      await runCompactReverseCycle({db:adapter,postgresDatabase:db,authorityEpoch:5,maxSteps:2});
      await db.query("UPDATE trading_storage.destination_deliveries SET lease_expires_at='2030-01-01T00:00:00.000Z' WHERE id=$1",[unresolved]);
      await runCompactReverseCycle({db:adapter,postgresDatabase:db,authorityEpoch:5,maxSteps:2});
      await assert.rejects(()=>executeCompactAuthorityHandoff(returnPlan),/Unsettled broker or destination delivery/);
      assert.equal((await db.query('SELECT writes_fenced FROM trading_storage.authority_control')).rows[0].writes_fenced,false);
      await db.query("UPDATE trading_storage.destination_deliveries SET lease_expires_at=NULL WHERE id=$1",[unresolved]);
      await runCompactReverseCycle({db:adapter,postgresDatabase:db,authorityEpoch:5,maxSteps:2});
      assert.deepEqual(await executeCompactAuthorityHandoff(returnPlan),{activeAuthority:'d1',authorityEpoch:6,consumersResumed:false});
      assert.equal(sqlite.prepare('SELECT phase FROM trading_standby_bootstrap WHERE authority_epoch=6').get().phase,'candidate');
      assert.equal(sqlite.prepare('SELECT last_sequence FROM trading_replication_checkpoints WHERE consumer=? AND authority_epoch=6').get(RETIRED_HISTORY_CONSUMER).last_sequence,0);
      assert.equal(sqlite.prepare('SELECT display_name FROM trading_workspace_access WHERE id=?').get(workspaceId).display_name,'pending return');
      sqlite.prepare('UPDATE trading_workspace_access SET display_name=? WHERE id=?').run('after return',workspaceId);
      assert.equal((await runCompactStandbyCycle({db:adapter,postgresDatabase:db,authorityEpoch:6,maxSteps:2})).pending,0);
      assert.equal((await db.query('SELECT display_name FROM trading_storage.trading_workspace_access WHERE id=$1',[workspaceId])).rows[0].display_name,'after return');
      await assert.rejects(()=>executeCompactAuthorityHandoff(returnPlan),/authority mismatch/);





    }finally{sqlite.close();}
    await db.query("UPDATE trading_storage.authority_control SET active_authority='d1',authority_epoch=1,writes_fenced=true WHERE singleton_id=1");
    const password=randomBytes(32).toString('hex');
    await provisionReplicaRole(db,{password,expectedDatabase:'trading_ci'});
    await assert.rejects(prepareTradingStandbyTarget(db,{expectedDatabase:'mkety'}),/identity gate/);
    const targetProof=await prepareTradingStandbyTarget(db,{expectedDatabase:'trading_ci'});
    assert.equal(targetProof.replicaTables,28);assert.equal(targetProof.promotionReady,false);
    assert.equal((await prepareTradingStandbyTarget(db,{expectedDatabase:'trading_ci'})).ok,true);
    const replicaUrl=new URL(url);replicaUrl.username='trading_replica_vpc';replicaUrl.password=password;
    const replica=await createPostgresTradingDatabase({connectionString:replicaUrl.toString()});
    try{
      assert.equal(Number((await replica.query('SELECT count(*) AS n FROM trading_storage.signal_logs')).rows[0].n),0);
      await replica.query('UPDATE trading_storage.trading_workspace_access SET display_name=$1 WHERE id=$2',['restricted write',workspaceId]);
      await assert.rejects(replica.query("UPDATE trading_storage.authority_control SET writes_fenced=false WHERE singleton_id=1"),e=>e.code==='42501');
      await assert.rejects(replica.query('SELECT * FROM trading_storage.standby_dirty_keys'),e=>e.code==='42501');
      const reverseProof=await prepareTradingStandbyTarget(db,{expectedDatabase:'trading_ci',prepareReverse:true});
      assert.equal(reverseProof.reverseQueuePrepared,true);
      assert.equal(reverseProof.operationLogsDeleted,0);
      assert.equal(Number((await replica.query('SELECT COUNT(*) n FROM trading_storage.standby_dirty_keys')).rows[0].n),0);
      await assert.rejects(replica.query("INSERT INTO trading_storage.standby_dirty_keys VALUES(1,'trading_workspace_access',$1,gen_random_uuid())",[workspaceId]),e=>e.code==='42501');
      await db.query("UPDATE trading_storage.authority_control SET active_authority='postgres',authority_epoch=2,writes_fenced=false WHERE singleton_id=1");
      await replica.query("UPDATE trading_storage.trading_workspace_access SET display_name='active runtime test' WHERE id=$1",[workspaceId]);
      assert.equal(Number((await replica.query('SELECT COUNT(*) n FROM trading_storage.standby_dirty_keys WHERE authority_epoch=2')).rows[0].n),1);
      await assert.rejects(replica.query("INSERT INTO trading_storage.standby_dirty_keys VALUES(3,'trading_workspace_access',$1,gen_random_uuid())",[workspaceId]),e=>e.code==='42501');
      assert.equal((await replica.query('DELETE FROM trading_storage.standby_dirty_keys WHERE authority_epoch=2')).rowCount,1);
      await assert.rejects(replica.query("UPDATE trading_storage.authority_control SET writes_fenced=true WHERE singleton_id=1"),e=>e.code==='42501');
      await db.query("UPDATE trading_storage.authority_control SET active_authority='d1',authority_epoch=3,writes_fenced=true WHERE singleton_id=1");

    }finally{await replica.close();}
  }finally{await db.close();}
});
