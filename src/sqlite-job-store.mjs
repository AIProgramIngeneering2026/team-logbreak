import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { CollectionJob, recoverInterruptedJobs } from './job.mjs';
import { emitEvent } from './event-log.mjs';

const migrationsDir = new URL('../migrations/', import.meta.url);
const keyLifetimeMs = 24 * 60 * 60 * 1_000;

function transaction(db, execute) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = execute();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function migrate(db) {
  transaction(db, () => {
    db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY NOT NULL) STRICT');
    const applied = db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?');
    const record = db.prepare('INSERT INTO schema_migrations (version) VALUES (?)');
    const migrations = readdirSync(migrationsDir).filter((name) => /^\d+.+\.sql$/.test(name)).sort();
    for (const name of migrations) {
      const version = name.split('_', 1)[0];
      if (applied.get(version)) continue;
      db.exec(readFileSync(new URL(name, migrationsDir), 'utf8'));
      record.run(version);
    }
  });
}

function snapshot(row) {
  return { id: row.id, status: row.status, result: JSON.parse(row.result_json) };
}

export class SqliteJobStore {
  #db;
  #now;
  #queries;

  constructor(filename, { now = Date.now } = {}) {
    this.#db = new DatabaseSync(filename);
    this.#now = now;
    try {
      this.#db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON');
      migrate(this.#db);
      const prepare = (sql) => this.#db.prepare(sql);
      this.#queries = {
        getJob: prepare('SELECT id, status, result_json FROM jobs WHERE editor_id = ? AND id = ?'),
        getKey: prepare('SELECT request_hash, job_id FROM job_idempotency_keys WHERE editor_id = ? AND key = ?'),
        expireKeys: prepare('DELETE FROM job_idempotency_keys WHERE expires_at <= ?'),
        insertJob: prepare(`INSERT INTO jobs
          (id, editor_id, status, request_json, creation_correlation_id) VALUES (?, ?, ?, ?, ?)`),
        insertKey: prepare(`INSERT INTO job_idempotency_keys
          (editor_id, key, request_hash, job_id, expires_at) VALUES (?, ?, ?, ?, ?)`),
        nextJob: prepare("SELECT * FROM jobs WHERE status = 'queued' ORDER BY rowid LIMIT 1"),
        interruptedJobs: prepare("SELECT * FROM jobs WHERE status IN ('collecting', 'processing')"),
        saveTransition: prepare('UPDATE jobs SET status = ?, result_json = ? WHERE id = ? AND status = ?'),
      };
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close() {
    this.#db.close();
  }

  health() {
    this.#db.prepare('SELECT id FROM jobs LIMIT 0').all();
    return true;
  }

  createJob({ editorId, idempotencyKey, from, to, sourceIds, correlationId = null }) {
    const request = JSON.stringify({ from, to, sourceIds });
    const canonicalRequest = JSON.stringify({ from, to, sourceIds: [...sourceIds].sort() });
    const requestHash = createHash('sha256').update(canonicalRequest).digest('hex');
    return transaction(this.#db, () => {
      const now = this.#now();
      this.#queries.expireKeys.run(now);
      const key = this.#queries.getKey.get(editorId, idempotencyKey);
      if (key) {
        if (key.request_hash !== requestHash) {
          throw Object.assign(new Error('Idempotency key already used with different parameters'), {
            code: 'idempotency_conflict',
          });
        }
        return { created: false, job: this.getJob({ editorId, jobId: key.job_id }) };
      }

      const job = new CollectionJob(randomUUID());
      job.enqueue();
      this.#queries.insertJob.run(job.id, editorId, job.status, request, correlationId);
      this.#queries.insertKey.run(editorId, idempotencyKey, requestHash, job.id, now + keyLifetimeMs);
      return { created: true, job: job.snapshot() };
    });
  }

  getJob({ editorId, jobId }) {
    const row = this.#queries.getJob.get(editorId, jobId);
    return row ? snapshot(row) : null;
  }

  getProposal({ editorId, jobId }) {
    const row = this.#db.prepare(`SELECT p.id, p.advice_json, d.choice, d.comment, d.decided_at
      FROM proposals p JOIN jobs j ON j.id = p.job_id
      LEFT JOIN proposal_decisions d ON d.proposal_id = p.id
      WHERE j.editor_id = ? AND j.id = ?`).get(editorId, jobId);
    if (!row) return null;
    return {
      jobId, proposalId: row.id, advice: JSON.parse(row.advice_json),
      status: row.choice ? 'decided' : 'pending',
      decision: row.choice ? { choice: row.choice, comment: row.comment, decidedAt: row.decided_at } : null,
    };
  }

  saveProposal({ editorId, jobId, advice }) {
    return transaction(this.#db, () => {
      this.#db.prepare(`INSERT INTO proposals (id, job_id, advice_json)
        SELECT ?, id, ? FROM jobs WHERE id = ? AND editor_id = ?
        ON CONFLICT(job_id) DO NOTHING`).run(randomUUID(), JSON.stringify(advice), jobId, editorId);
      return this.getProposal({ editorId, jobId });
    });
  }

  saveDecision({ editorId, proposalId, choice, comment }) {
    return transaction(this.#db, () => {
      const row = this.#db.prepare(`SELECT p.job_id FROM proposals p JOIN jobs j ON j.id = p.job_id
        WHERE p.id = ? AND j.editor_id = ?`).get(proposalId, editorId);
      if (!row) return null;
      this.#db.prepare(`INSERT INTO proposal_decisions (proposal_id, choice, comment, decided_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(proposal_id) DO NOTHING`)
        .run(proposalId, choice, comment, new Date(this.#now()).toISOString());
      return this.getProposal({ editorId, jobId: row.job_id });
    });
  }

  recoverInterrupted({ onEvent = () => {} } = {}) {
    for (const row of this.#queries.interruptedJobs.all()) {
      const job = this.#restore(row);
      recoverInterruptedJobs([job]);
      emitEvent(onEvent, {
        event: 'job_finished', level: 'error', operation: 'collect_job',
        jobId: row.id, correlationId: row.creation_correlation_id,
        outcome: job.status, failureCode: job.snapshot().result.code,
      });
    }
  }

  async runNext(dispatcher, { onEvent = () => {} } = {}) {
    const row = this.#queries.nextJob.get();
    if (!row) return null;

    const job = this.#restore(row);
    const { from, to, sourceIds } = JSON.parse(row.request_json);
    const context = {
      jobId: job.id,
      correlationId: row.creation_correlation_id,
      operation: 'collect_job',
    };
    emitEvent(onEvent, { event: 'job_started', level: 'info', ...context, outcome: 'started' });
    try {
      await dispatcher.run(job, {
        from: `${from}T00:00:00.000Z`,
        to: `${to}T23:59:59.999Z`,
        sourceIds,
      });
      const result = job.snapshot();
      const failureCode = result.result?.code ?? result.result?.sourceFailures?.[0]?.code ?? null;
      emitEvent(onEvent, {
        event: 'job_finished', level: result.status === 'failed' ? 'error' : 'info',
        ...context, outcome: result.status, ...(failureCode && { failureCode }),
      });
      return result;
    } catch (error) {
      emitEvent(onEvent, {
        event: 'job_execution_error', level: 'error', ...context,
        outcome: 'error', failureCode: 'unexpected_error',
      });
      throw error;
    }
  }

  #restore(row) {
    return CollectionJob.restore(snapshot(row), {
      saveTransition: ({ id, status, result }, previousStatus) => {
        // A single SQLite statement commits the status and result together.
        const saved = this.#queries.saveTransition.run(status, JSON.stringify(result), id, previousStatus);
        if (saved.changes !== 1) throw new Error('Stored Job status changed before transition');
      },
    });
  }
}
