import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { CollectionJob } from './job.mjs';
import { emitEvent } from './event-log.mjs';

const migrationsDir = new URL('../migrations/postgres/', import.meta.url);
const lifetimeMs = 86_400_000;
const snapshot = (row) => row ? { id: row.id, status: row.status, result: row.result_json } : null;

export function emitInterruptedJob(onEvent, row) {
  emitEvent(onEvent, {
    event: 'job_finished', level: 'error', operation: 'collect_job',
    jobId: row.id, correlationId: row.creation_correlation_id,
    outcome: 'failed', failureCode: 'job_interrupted',
  });
}

export async function inTransaction(pool, execute) {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const result = await execute(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { broken = true; }
    throw error;
  } finally { client.release(broken); }
}

export async function migratePostgres(pool) {
  await inTransaction(pool, async (db) => {
    // Serialize schema changes even when two application instances start together.
    await db.query('SELECT pg_advisory_xact_lock(704007001)');
    await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY)');
    const files = readdirSync(migrationsDir).filter((name) => /^\d+.+\.sql$/.test(name)).sort();
    for (const name of files) {
      const version = name.split('_', 1)[0];
      const applied = await db.query('SELECT 1 FROM schema_migrations WHERE version = $1', [version]);
      if (applied.rowCount) continue;
      await db.query(readFileSync(new URL(name, migrationsDir), 'utf8'));
      await db.query('INSERT INTO schema_migrations(version) VALUES ($1)', [version]);
    }
  });
}

export class PostgresJobStore {
  constructor(pool, { now = Date.now } = {}) { this.pool = pool; this.now = now; }

  static async open(connectionString, options = {}) {
    if (typeof connectionString !== 'string' || !/^postgres(?:ql)?:\/\//.test(connectionString)) {
      throw new TypeError('Configure DATABASE_URL with a PostgreSQL connection URL');
    }
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({
      connectionString, max: 8, connectionTimeoutMillis: 1_000,
      idleTimeoutMillis: 5_000, statement_timeout: 2_000, query_timeout: 3_000,
    });
    // Idle sockets can fail when PostgreSQL stops. pg discards these clients;
    // future queries acquire fresh connections. Never log the connection URL.
    pool.on('error', () => {});
    try {
      await migratePostgres(pool);
      return new PostgresJobStore(pool, options);
    } catch (error) { await pool.end(); throw error; }
  }

  close() { return this.pool.end(); }

  async health() {
    await this.pool.query('SELECT id FROM jobs LIMIT 0');
    return true;
  }

  async createJob({ editorId, idempotencyKey, from, to, sourceIds, correlationId = null }) {
    const request = { from, to, sourceIds };
    const canonical = JSON.stringify({ from, to, sourceIds: [...sourceIds].sort() });
    const requestHash = createHash('sha256').update(canonical).digest('hex');
    return inTransaction(this.pool, async (db) => {
      // The lock exists even before the key's first INSERT. Separate connections
      // with the same (editor, key) cannot create two Jobs.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [JSON.stringify([editorId, idempotencyKey])]);
      const now = this.now();
      await db.query('DELETE FROM job_idempotency_keys WHERE editor_id=$1 AND key=$2 AND expires_at <= $3',
        [editorId, idempotencyKey, now]);
      const existing = await db.query(`SELECT k.request_hash, j.* FROM job_idempotency_keys k
        JOIN jobs j ON j.id=k.job_id WHERE k.editor_id=$1 AND k.key=$2`, [editorId, idempotencyKey]);
      if (existing.rowCount) {
        const row = existing.rows[0];
        if (row.request_hash !== requestHash) {
          throw Object.assign(new Error('Idempotency conflict'), { code: 'idempotency_conflict' });
        }
        return { created: false, job: snapshot(row) };
      }
      const id = randomUUID();
      const inserted = await db.query(`INSERT INTO jobs
        (id, editor_id, status, request_json, creation_correlation_id)
        VALUES ($1,$2,'queued',$3,$4) RETURNING *`, [id, editorId, JSON.stringify(request), correlationId]);
      await db.query(`INSERT INTO job_idempotency_keys
        (editor_id,key,request_hash,job_id,expires_at) VALUES ($1,$2,$3,$4,$5)`,
      [editorId, idempotencyKey, requestHash, id, now + lifetimeMs]);
      return { created: true, job: snapshot(inserted.rows[0]) };
    });
  }

  async getJob({ editorId, jobId }) {
    const result = await this.pool.query('SELECT * FROM jobs WHERE editor_id=$1 AND id=$2', [editorId, jobId]);
    return snapshot(result.rows[0]);
  }

  async recoverInterrupted({ onEvent = () => {} } = {}) {
    // A worker keeps a session advisory lock while executing a Job. Recovery
    // may only fail abandoned Jobs; it must not fail another live worker's Job.
    const recovered = await inTransaction(this.pool, async (db) => {
      const changed = [];
      const rows = await db.query("SELECT id FROM jobs WHERE status IN ('collecting','processing')");
      for (const { id } of rows.rows) {
        const lock = await db.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 1)) AS acquired', [id]);
        if (!lock.rows[0].acquired) continue;
        const saved = await db.query(`UPDATE jobs SET status='failed', result_json=$2
          WHERE id=$1 AND status IN ('collecting','processing')
          RETURNING id, creation_correlation_id`,
        [id, JSON.stringify({ code: 'job_interrupted', items: [], sourceFailures: [] })]);
        changed.push(...saved.rows);
      }
      return changed;
    });
    // Never claim a terminal state in the journal before the DB commits it.
    for (const row of recovered) emitInterruptedJob(onEvent, row);
  }

  async runNext(dispatcher, { onEvent = () => {} } = {}) {
    const db = await this.pool.connect();
    let row;
    let lockedId;
    let broken = false;
    try {
      await db.query('BEGIN');
      const next = await db.query("SELECT * FROM jobs WHERE status='queued' ORDER BY sequence FOR UPDATE SKIP LOCKED LIMIT 1");
      if (!next.rowCount) { await db.query('COMMIT'); return null; }
      row = next.rows[0];
      const lock = await db.query('SELECT pg_try_advisory_lock(hashtextextended($1, 1)) AS acquired', [row.id]);
      if (!lock.rows[0].acquired) { await db.query('COMMIT'); return null; }
      lockedId = row.id;
      await db.query("UPDATE jobs SET status='collecting' WHERE id=$1", [row.id]);
      await db.query('COMMIT');

      // CollectionJob has synchronous transitions. Keep its intermediate state
      // in memory; PostgreSQL has the durable collecting claim until the final
      // status AND result are committed in one UPDATE. No long DB transaction
      // stays open during external HTTP calls.
      const job = CollectionJob.restore({ ...snapshot(row), status: 'queued' });
      const context = { jobId: row.id, correlationId: row.creation_correlation_id, operation: 'collect_job' };
      emitEvent(onEvent, { event: 'job_started', level: 'info', ...context, outcome: 'started' });
      let unexpected;
      try {
        const { from, to, sourceIds } = row.request_json;
        await dispatcher.run(job, {
          from: `${from}T00:00:00.000Z`, to: `${to}T23:59:59.999Z`, sourceIds,
        });
      } catch (error) {
        unexpected = error;
        if (job.status === 'queued') job.start();
        if (['collecting', 'processing'].includes(job.status)) {
          job.fail({ code: 'unexpected_error', items: [], sourceFailures: [] });
        }
      }
      const result = job.snapshot();
      const saved = await db.query(`UPDATE jobs SET status=$2, result_json=$3
        WHERE id=$1 AND status='collecting'`, [job.id, result.status, JSON.stringify(result.result)]);
      if (saved.rowCount !== 1) throw new Error('Stored Job claim was lost');
      const failureCode = result.result?.code ?? result.result?.sourceFailures?.[0]?.code;
      emitEvent(onEvent, { event: 'job_finished', level: result.status === 'failed' ? 'error' : 'info',
        ...context, outcome: result.status, ...(failureCode && { failureCode }) });
      if (unexpected) throw unexpected;
      return result;
    } catch (error) {
      try { await db.query('ROLLBACK'); } catch { broken = true; }
      throw error;
    } finally {
      if (lockedId && !broken) {
        try { await db.query('SELECT pg_advisory_unlock(hashtextextended($1, 1))', [lockedId]); }
        catch { broken = true; }
      }
      db.release(broken);
    }
  }
}
