/**
 * Orchestrates a database conversion: describe source -> plan -> write target.
 * Pure orchestration; drivers are only touched through readers/writers (and lazily in openTarget).
 */
import crypto from 'crypto';
import { createReader } from './readers.js';
import { buildSqlPlan, buildMongoPlan, renderSqlDdl } from './plan.js';
import { coerceValue, normalizeEngine, renderType, ENGINE_LABELS, SUPPORTED_PAIRS } from './typeMap.js';
import { ScriptWriter, SqliteWriter, MySqlWriter, PgWriter, MongoWriter, MongoJsonWriter } from './writers.js';

export { SUPPORTED_PAIRS, ENGINE_LABELS };

export function assertSupportedPair(sourceEngine, targetEngine) {
  if (!sourceEngine) throw new Error('The connected database type is not supported for conversion.');
  if (!targetEngine) throw new Error('Unknown target database type.');
  if (sourceEngine === targetEngine) {
    throw new Error(`Source and target are both ${ENGINE_LABELS[sourceEngine]}. Choose a different target engine.`);
  }
}

export function buildPlan(source, targetEngine) {
  return targetEngine === 'mongodb' ? buildMongoPlan(source) : buildSqlPlan(source, targetEngine);
}

/* ------------------------------------------------------------------ preview */

export async function previewMigration(adapter, targetType) {
  const reader = createReader(adapter);
  const target = normalizeEngine(targetType);
  assertSupportedPair(reader.engine, target);

  const source = await reader.describe();
  const plan = buildPlan(source, target);

  let script = '';
  let tables;
  if (plan.kind === 'sql') {
    const ddl = renderSqlDdl(plan, target);
    script = [...ddl.tables.map(t => t.create), ...ddl.indexes, ...ddl.foreignKeys.map(f => f.sql)].join('\n\n');
    tables = plan.tables.map(t => ({
      name: t.name,
      rows: t.rowCount,
      columns: t.columns.map(c => {
        const src = source.tables.find(s => s.name === t.sourceName)?.columns.find(x => (x.sourceName ?? x.name) === c.sourceName);
        return {
          name: c.name,
          from: src?.rawType || c.canon.base,
          to: renderType(c.canon, target, { indexed: t.keyCols.includes(c.name) }) + (c.autoIncrement ? ' (auto-increment)' : '')
        };
      }),
      primaryKey: t.primaryKey,
      foreignKeys: t.foreignKeys.length,
      indexes: t.indexes.length
    }));
  } else {
    tables = plan.collections.map(c => ({
      name: c.name,
      rows: c.rowCount,
      columns: c.columns.map(col => ({
        name: c.idColumn === col ? `_id (from ${col.name})` : col.name,
        from: source.tables.find(s => s.name === c.name)?.columns.find(x => x.name === col.sourceName)?.rawType || col.canon.base,
        to: col.canon.base
      })),
      primaryKey: c.idColumn ? ['_id'] : [],
      foreignKeys: 0,
      indexes: c.indexes.length
    }));
    script = '// Each table becomes a collection; a single-column primary key becomes _id.';
  }

  return {
    source: { engine: reader.engine, label: ENGINE_LABELS[reader.engine], databaseName: source.databaseName },
    target: { engine: target, label: ENGINE_LABELS[target] },
    totals: {
      tables: tables.length,
      rows: tables.reduce((n, t) => n + (t.rows || 0), 0)
    },
    tables,
    script,
    warnings: plan.warnings
  };
}

/* ------------------------------------------------------------------ run */

function convertRow(plan, tablePlan, row, targetEngine) {
  if (plan.kind === 'sql') {
    return tablePlan.columns.map(c => coerceValue(row[c.sourceName], c.canon, targetEngine));
  }
  const doc = {};
  for (const c of tablePlan.columns) {
    const v = coerceValue(row[c.sourceName], c.canon, 'mongodb');
    if (tablePlan.idColumn === c) doc._id = v;
    else doc[c.name] = v;
  }
  return doc;
}

/**
 * @param {object}   args
 * @param {object}   args.adapter       connected source adapter
 * @param {string}   args.targetType
 * @param {object}   args.writer        see writers.js
 * @param {object}   [args.options]     { dropIfExists, batchSize }
 * @param {Function} [args.onProgress]  (progress) => void
 */
export async function runMigration({ adapter, targetType, writer, options = {}, onProgress = () => {} }) {
  const reader = createReader(adapter);
  const target = normalizeEngine(targetType);
  assertSupportedPair(reader.engine, target);
  const batchSize = options.batchSize || 1000;

  const progress = { phase: 'reading schema', tables: [], currentTable: null };
  const emit = () => onProgress(JSON.parse(JSON.stringify(progress)));
  emit();

  try {
    const source = await reader.describe();
    const plan = buildPlan(source, target);
    const items = plan.kind === 'sql' ? plan.tables : plan.collections;
    const byName = new Map(items.map(t => [t.name, t]));
    const srcBy = new Map(source.tables.map(t => [t.name, t]));

    progress.tables = plan.order.map(n => ({ name: n, total: byName.get(n).rowCount || 0, done: 0, status: 'pending' }));
    progress.phase = 'creating schema';
    emit();
    await writer.prepare(plan, { dropIfExists: Boolean(options.dropIfExists) });

    progress.phase = 'copying data';
    for (const name of plan.order) {
      const tp = byName.get(name);
      const src = srcBy.get(plan.kind === 'sql' ? tp.sourceName : tp.name);
      const row = progress.tables.find(t => t.name === name);
      row.status = 'running';
      progress.currentTable = name;
      emit();
      try {
        for await (const batch of reader.rows(src, { batchSize })) {
          const converted = batch.map(r => convertRow(plan, tp, r, target));
          await writer.insert(tp, converted);
          row.done += batch.length;
          emit();
        }
      } catch (e) {
        throw new Error(`Copying "${name}" failed after ${row.done} rows: ${e.message}`);
      }
      row.status = 'done';
      emit();
    }

    progress.phase = 'finishing (indexes & constraints)';
    progress.currentTable = null;
    emit();
    await writer.finalize();
    // Capture downloadable output before the writer is closed (SQLite export needs the open db)
    const file = typeof writer.result === 'function' ? writer.result() : null;

    progress.phase = 'done';
    emit();
    return {
      file,
      plan,
      warnings: [...plan.warnings, ...writer.warnings],
      tables: progress.tables
    };
  } catch (err) {
    await writer.abort?.();
    throw err;
  } finally {
    await writer.close?.();
  }
}

/* ------------------------------------------------------------------ target connection */

const SAFE_DB_NAME = /^[A-Za-z0-9_$][A-Za-z0-9_$-]{0,62}$/;

/** "My Shop.db" -> "my_shop" ; always a valid, safe database name. */
export function sanitizeDatabaseName(raw, fallback = 'converted_db') {
  const base = String(raw || '')
    .replace(/\.(sqlite3?|db|sql|json)$/i, '')
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 55);
  return base || fallback;
}

/** Name used when the user leaves the target database blank, e.g. "shop_converted". */
export function defaultTargetDatabaseName(sourceAdapter) {
  const raw = sourceAdapter?.databaseName || sourceAdapter?.config?.databaseName || sourceAdapter?.config?.database || sourceAdapter?.config?.name;
  return `${sanitizeDatabaseName(raw, 'database')}_converted`.slice(0, 63);
}

/** Splits a connection string into { url, database } (database may be ''). Returns null if unparsable. */
function parseConnectionString(cs) {
  try {
    const url = new URL(cs);
    return { url, database: decodeURIComponent(url.pathname.replace(/^\//, '')) };
  } catch {
    return null;
  }
}

function withDatabase(cs, database) {
  const parsed = parseConnectionString(cs);
  if (!parsed) return cs;
  parsed.url.pathname = `/${encodeURIComponent(database)}`;
  return parsed.url.toString();
}

/**
 * Resolves where the converted data should go: { type, database, config } where `config` is the
 * adapter config *with* the database filled in (a default is generated when the user left it blank).
 */
export function resolveTargetConfig(cfg, defaultName) {
  const type = normalizeEngine(cfg?.type);
  if (!type || type === 'sqlite') throw new Error('A live target connection is only available for MySQL, PostgreSQL and MongoDB.');

  const config = { ...cfg };
  let database = String(cfg.databaseName || cfg.database || '').trim();
  if (!database && cfg.connectionString) {
    const parsed = parseConnectionString(cfg.connectionString);
    database = parsed?.database || '';
  }
  const generated = !database;
  if (generated) database = sanitizeDatabaseName(defaultName, 'converted_db');
  if (!SAFE_DB_NAME.test(database)) {
    throw new Error(`"${database}" is not a valid database name. Use letters, numbers and underscores only (max 63 characters).`);
  }
  config.databaseName = database;
  if (cfg.connectionString) config.connectionString = withDatabase(cfg.connectionString, database);
  return { type, database, config, generated };
}

/** Builds (but does not connect) an adapter for the given engine. */
async function buildAdapter(type, config) {
  if (type === 'mysql') {
    const { MySQLAdapter } = await import('../adapters/SQLAdapters.js');
    return new MySQLAdapter(config);
  }
  if (type === 'postgres') {
    const { PostgreSQLAdapter } = await import('../adapters/SQLAdapters.js');
    return new PostgreSQLAdapter(config);
  }
  const { MongoDBAdapter } = await import('../adapters/NoSQLAdapters.js');
  return new MongoDBAdapter(config);
}

const qMy = n => `\`${String(n).replace(/`/g, '``')}\``;
const qPg = n => `"${String(n).replace(/"/g, '""')}"`;

/**
 * Creates the target database if it does not exist yet.
 * @returns {Promise<boolean>} true when this call created it
 */
export async function ensureDatabase(type, config, database, factory = buildAdapter) {
  if (type === 'mongodb') return false; // MongoDB creates the database with its first collection

  // 1. Already there? Then there is nothing to create (and no CREATE privilege is needed).
  const probe = await factory(type, config);
  try {
    await probe.connect();
    await probe.disconnect?.();
    return false;
  } catch (probeErr) {
    await probe.disconnect?.();
    if (!isMissingDatabaseError(type, probeErr)) throw probeErr;
  }

  // 2. Connect to the server itself (no database / maintenance database) and create it.
  const adminConfig = { ...config };
  if (type === 'mysql') {
    delete adminConfig.databaseName;
    delete adminConfig.database;
    if (config.connectionString) {
      const parsed = parseConnectionString(config.connectionString);
      if (parsed) {
        parsed.url.pathname = '/';
        adminConfig.connectionString = parsed.url.toString();
      }
    }
  } else {
    adminConfig.databaseName = 'postgres';
    if (config.connectionString) adminConfig.connectionString = withDatabase(config.connectionString, 'postgres');
  }

  const admin = await factory(type, adminConfig);
  try {
    await admin.connect();
    if (type === 'mysql') {
      await admin.connection.query(`CREATE DATABASE IF NOT EXISTS ${qMy(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    } else {
      await admin.client.query(`CREATE DATABASE ${qPg(database)} ENCODING 'UTF8'`);
    }
    return true;
  } catch (err) {
    throw new Error(`Database "${database}" does not exist and could not be created automatically: ${err.message}. Create it manually or use an account with CREATE DATABASE permission.`);
  } finally {
    await admin.disconnect?.();
  }
}

function isMissingDatabaseError(type, err) {
  const m = String(err?.message || err);
  return type === 'mysql'
    ? /unknown database|ER_BAD_DB_ERROR/i.test(m)
    : /database ".*" does not exist|3D000/i.test(m);
}

/** Drops a database this process created (used to leave nothing behind when a conversion fails). */
export async function dropDatabase(type, config, database, factory = buildAdapter) {
  if (type === 'mongodb') {
    const a = await factory(type, config);
    try {
      await a.connect();
      await a.client.db(database).dropDatabase();
    } finally {
      await a.disconnect?.();
    }
    return;
  }
  const adminConfig = { ...config };
  if (type === 'mysql') {
    delete adminConfig.databaseName;
    delete adminConfig.database;
    if (config.connectionString) {
      const parsed = parseConnectionString(config.connectionString);
      if (parsed) { parsed.url.pathname = '/'; adminConfig.connectionString = parsed.url.toString(); }
    }
  } else {
    adminConfig.databaseName = 'postgres';
    if (config.connectionString) adminConfig.connectionString = withDatabase(config.connectionString, 'postgres');
  }
  const admin = await factory(type, adminConfig);
  try {
    await admin.connect();
    if (type === 'mysql') await admin.connection.query(`DROP DATABASE IF EXISTS ${qMy(database)}`);
    else await admin.client.query(`DROP DATABASE IF EXISTS ${qPg(database)}`);
  } finally {
    await admin.disconnect?.();
  }
}

/**
 * Opens the live target. The database is created automatically when it does not exist.
 * @returns {Promise<{ adapter, type, database, created, config }>}
 */
export async function prepareTarget(cfg, encrypt, { defaultName, factory = buildAdapter } = {}) {
  const resolved = resolveTargetConfig(cfg, defaultName);
  const { type, database } = resolved;
  if (!resolved.config.connectionString && !resolved.config.host && type !== 'mongodb') throw new Error('Target host is required.');

  const config = { ...resolved.config, password: cfg.password ? encrypt(cfg.password) : undefined };
  const created = await ensureDatabase(type, config, database, factory);

  let adapter = await factory(type, config);
  try {
    await adapter.connect();
  } catch (err) {
    // MongoDB users are usually defined in "admin" while the new database does not exist yet.
    if (type === 'mongodb' && config.username && !config.authSource && /auth/i.test(err.message)) {
      config.authSource = 'admin';
      adapter = await factory(type, config);
      await adapter.connect();
    } else {
      if (created) await dropDatabase(type, config, database, factory).catch(() => {});
      throw err;
    }
  }
  return { adapter, type, database, created, config };
}

/** @deprecated kept for callers that only need the adapter */
export async function openTargetAdapter(cfg, encrypt, opts) {
  return (await prepareTarget(cfg, encrypt, opts)).adapter;
}

export function createDownloadWriter(targetEngine) {
  if (targetEngine === 'sqlite') return new SqliteWriter();
  if (targetEngine === 'mongodb') return new MongoJsonWriter();
  return new ScriptWriter(targetEngine);
}

export async function createLiveWriter(targetEngine, adapter) {
  if (targetEngine === 'mysql') return new MySqlWriter(adapter);
  if (targetEngine === 'postgres') return new PgWriter(adapter);
  return new MongoWriter(adapter);
}

/* ------------------------------------------------------------------ job registry */

const jobs = new Map();
const JOB_TTL_MS = 60 * 60 * 1000;

function sweep() {
  const now = Date.now();
  for (const [id, j] of jobs) if (now - j.startedAt > JOB_TTL_MS) jobs.delete(id);
}

export function getJob(id) {
  return jobs.get(id);
}

/** Starts a background job and returns its id immediately. */
export function startJob({ projectId, userId, mode, targetType, run }) {
  sweep();
  const id = crypto.randomUUID();
  const job = {
    id,
    projectId,
    userId,
    mode,
    target: normalizeEngine(targetType),
    status: 'running',
    progress: null,
    warnings: [],
    error: null,
    file: null,
    targetDatabase: null,
    databaseCreated: false,
    startedAt: Date.now(),
    finishedAt: null
  };
  jobs.set(id, job);

  Promise.resolve()
    .then(() => run(p => { job.progress = p; }, job))
    .then(res => {
      job.warnings = res.warnings || [];
      job.file = res.file || null;
      job.targetDatabase = res.targetDatabase || null;
      job.databaseCreated = Boolean(res.databaseCreated);
      job.status = 'done';
    })
    .catch(err => {
      job.status = 'error';
      job.error = err.message || 'Conversion failed';
    })
    .finally(() => { job.finishedAt = Date.now(); });

  return job;
}

export function publicJob(job) {
  return {
    id: job.id,
    status: job.status,
    mode: job.mode,
    target: job.target,
    progress: job.progress,
    warnings: job.warnings,
    error: job.error,
    hasFile: Boolean(job.file),
    targetDatabase: job.targetDatabase,
    databaseCreated: job.databaseCreated,
    filename: job.file?.filename,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt
  };
}
