import test from 'node:test';
import assert from 'node:assert/strict';
import { syncD1StandbyBatch, syncPostgresStandbyBatch } from '../src/persistence/trading_standby_transfer.js';

function fixture(source, { mismatch = false, failRead = false } = {}) {
  const queries = [];
  const db = {
    prepare(sql) {
      queries.push(['d1',sql]);
      const stmt = {
        bind() { return stmt; },
        async first() {
          assert.match(sql,/trading_storage_control/);
          return { active_authority: source, authority_epoch: 1, writes_fenced: source === 'postgres' ? 1 : 0 };
        },
        async all() {
          assert.match(sql,/trading_standby_dirty_keys/);
          return failRead ? { success: false } : { success: true, results: [] };
        },
      };
      return stmt;
    },
    async batch() { assert.fail('idle cycle must not write D1'); },
  };
  const postgresDatabase = {
    async transaction(fn) {
      return fn(async (sql) => {
        queries.push(['pg',sql]);
        if (sql.includes('authority_control')) return { rows: [{ active_authority: source, authority_epoch: mismatch ? 2 : 1, writes_fenced: source === 'd1' }] };
        if (sql.includes('standby_dirty_keys')) return { rows: [] };
        if (sql.includes('information_schema.columns')) assert.fail('idle cycle must not load transfer definitions');
        assert.fail('unexpected query: '+sql);
      });
    },
  };
  return { db, postgresDatabase, queries };
}

for (const [source, sync] of [['d1', syncD1StandbyBatch], ['postgres', syncPostgresStandbyBatch]]) {
  test(source+' idle compact replication retains both authority gates without schema enumeration or writes', async () => {
    const {db,postgresDatabase,queries}=fixture(source);
    assert.deepEqual(await sync({db,postgresDatabase,authorityEpoch:1}),{selected:0,acknowledged:0});
    assert.equal(queries.filter(([_,sql])=>sql.includes('authority_control')||sql.includes('trading_storage_control')).length,2);
    assert.equal(queries.filter(([_,sql])=>sql.includes('standby_dirty_keys')).length,1);
  });
  test(source+' idle compact replication fails closed on authority mismatch', async () => {
    const {db,postgresDatabase,queries}=fixture(source,{mismatch:true});
    await assert.rejects(sync({db,postgresDatabase,authorityEpoch:1}),/authority mismatch/);
    assert.equal(queries.filter(([_,sql])=>sql.includes('standby_dirty_keys')).length,0);
  });
}
test('D1 dirty-key read errors do not masquerade as idle',async()=>{
  const {db,postgresDatabase}=fixture('d1',{failRead:true});
  await assert.rejects(syncD1StandbyBatch({db,postgresDatabase,authorityEpoch:1}),/D1 standby read failed/);
});
