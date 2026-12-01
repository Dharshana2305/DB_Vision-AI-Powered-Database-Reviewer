import test from 'node:test';
import assert from 'node:assert';
import {
  sanitizeDatabaseName,
  defaultTargetDatabaseName,
  resolveTargetConfig,
  ensureDatabase,
  prepareTarget
} from '../server/migration/MigrationService.js';

/** Fake driver adapters: record every statement, simulate which databases exist on the "server". */
function fakeServer({ existing = [], canCreate = true } = {}) {
  const dbs = new Set(['postgres', ...existing]); // the maintenance DB always exists
  const log = [];
  const factory = async (type, config) => {
    const database = config.databaseName;
    const run = async sql => {
      log.push(sql);
      if (/^CREATE DATABASE/i.test(sql)) {
        if (!canCreate) throw new Error('permission denied to create database');
        dbs.add(sql.match(/DATABASE (?:IF NOT EXISTS )?[`"]([^`"]+)[`"]/i)[1]);
      }
    };
    return {
      type,
      connection: { query: run },
      client: { query: run },
      async connect() {
        if (database && !dbs.has(database)) {
          throw new Error(type === 'mysql' ? `Unknown database '${database}'` : `database "${database}" does not exist`);
        }
      },
      async disconnect() {}
    };
  };
  return { factory, dbs, log };
}

test('database names are sanitised and defaulted from the source', () => {
  assert.strictEqual(sanitizeDatabaseName('My Shop.sqlite'), 'My_Shop');
  assert.strictEqual(sanitizeDatabaseName('   '), 'converted_db');
  assert.strictEqual(defaultTargetDatabaseName({ databaseName: 'shop.db' }), 'shop_converted');
});

test('blank target database gets a generated name; invalid names are rejected', () => {
  const r = resolveTargetConfig({ type: 'mysql', host: 'h' }, 'shop_converted');
  assert.strictEqual(r.database, 'shop_converted');
  assert.ok(r.generated);
  assert.throws(() => resolveTargetConfig({ type: 'mysql', databaseName: 'x`; DROP DATABASE y' }, 'a'), /not a valid database name/);
});

test('connection string without a database gets the generated one', () => {
  const r = resolveTargetConfig({ type: 'postgres', connectionString: 'postgresql://u:p@db.local:5432' }, 'shop_converted');
  assert.match(r.config.connectionString, /\/shop_converted$/);
});

test('MySQL: missing database is created automatically', async () => {
  const srv = fakeServer();
  const created = await ensureDatabase('mysql', { databaseName: 'newdb' }, 'newdb', srv.factory);
  assert.strictEqual(created, true);
  assert.ok(srv.dbs.has('newdb'));
  assert.ok(srv.log.some(l => /CREATE DATABASE IF NOT EXISTS `newdb`/.test(l)));
});

test('PostgreSQL: missing database is created automatically', async () => {
  const srv = fakeServer();
  assert.strictEqual(await ensureDatabase('postgres', { databaseName: 'newdb' }, 'newdb', srv.factory), true);
  assert.ok(srv.log.some(l => /CREATE DATABASE "newdb"/.test(l)));
});

test('existing database is reused, nothing is created', async () => {
  const srv = fakeServer({ existing: ['present'] });
  assert.strictEqual(await ensureDatabase('mysql', { databaseName: 'present' }, 'present', srv.factory), false);
  assert.strictEqual(srv.log.length, 0);
});

test('MongoDB needs no creation step', async () => {
  const srv = fakeServer();
  assert.strictEqual(await ensureDatabase('mongodb', { databaseName: 'x' }, 'x', srv.factory), false);
});

test('creation failure gives an actionable message', async () => {
  const srv = fakeServer({ canCreate: false });
  await assert.rejects(ensureDatabase('postgres', { databaseName: 'nope' }, 'nope', srv.factory), /could not be created automatically.*CREATE DATABASE permission/);
});

test('prepareTarget creates the database, connects, and reports it', async () => {
  const srv = fakeServer();
  const t = await prepareTarget({ type: 'mysql', host: 'h', username: 'u', password: 'secret' }, v => `enc(${v})`, { defaultName: 'shop_converted', factory: srv.factory });
  assert.strictEqual(t.database, 'shop_converted');
  assert.strictEqual(t.created, true);
  assert.ok(srv.dbs.has('shop_converted'));
});
