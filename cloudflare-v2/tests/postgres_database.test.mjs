import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresTradingDatabase } from '../src/persistence/postgres_database.js';

class FakeClient {
  constructor(options) { this.options = options; this.calls = []; }
  async connect() { this.calls.push('connect'); }
  async query(text, values = []) { this.calls.push([text, values]); return { rows: [] }; }
  async end() { this.calls.push('end'); }
}

test('Postgres factory uses the dedicated Hyperdrive connection string and opens one client', async () => {
  const db = await createPostgresTradingDatabase({ connectionString: 'postgres://dedicated' }, { ClientClass: FakeClient });
  assert.equal(db.client.options.connectionString, 'postgres://dedicated');
  assert.deepEqual(db.client.calls, ['connect']);
  await db.close();
  assert.deepEqual(db.client.calls, ['connect', 'end']);
});

test('Postgres transaction commits only after successful callback', async () => {
  const db = await createPostgresTradingDatabase({ connectionString: 'postgres://dedicated' }, { ClientClass: FakeClient });
  const result = await db.transaction(async query => { await query('UPDATE trading_storage.x SET y = $1', [4]); return 'ok'; });
  assert.equal(result, 'ok');
  assert.deepEqual(db.client.calls.slice(1).map(x => Array.isArray(x) ? x[0] : x), [
    'BEGIN', 'UPDATE trading_storage.x SET y = $1', 'COMMIT',
  ]);
});

test('Postgres transaction rolls back and preserves the original callback error', async () => {
  const db = await createPostgresTradingDatabase({ connectionString: 'postgres://dedicated' }, { ClientClass: FakeClient });
  await assert.rejects(() => db.transaction(async () => { throw new Error('write failed'); }), /write failed/);
  assert.equal(db.client.calls.at(-1)[0], 'ROLLBACK');
});

test('Postgres database refuses missing Hyperdrive credentials', async () => {
  await assert.rejects(() => createPostgresTradingDatabase({}), /TRADING_PG/);
});

test('lazy passive session does not connect or end an unused client', async () => {
  const db = await createPostgresTradingDatabase({ connectionString: 'postgres://dedicated' }, { ClientClass: FakeClient, lazy: true });
  assert.deepEqual(db.client.calls, []);
  await db.close();
  assert.deepEqual(db.client.calls, []);
});

test('lazy session connects once on actual SQL and closes normally', async () => {
  const db = await createPostgresTradingDatabase({ connectionString: 'postgres://dedicated' }, { ClientClass: FakeClient, lazy: true });
  await db.query('SELECT 1');
  await db.query('SELECT 2');
  await db.close();
  assert.deepEqual(db.client.calls, ['connect', ['SELECT 1', []], ['SELECT 2', []], 'end']);
});

test('failed lazy connection closes the client once and preserves SQLSTATE', async () => {
  const original = Object.assign(new Error('connection failed'), { code: '08006' });
  class BrokenClient extends FakeClient {
    async connect() { this.calls.push('connect'); throw original; }
    async end() { this.calls.push('end'); throw new Error('cleanup failed'); }
  }
  const db = await createPostgresTradingDatabase({ connectionString: 'postgres://dedicated' }, { ClientClass: BrokenClient, lazy: true });
  await assert.rejects(() => db.query('SELECT 1'), error => error === original);
  await db.close();
  assert.deepEqual(db.client.calls, ['connect', 'end']);
  await assert.rejects(() => db.query('SELECT 2'), /session is closed/);
});
