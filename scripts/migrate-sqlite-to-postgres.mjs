import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PostgresJobStore, inTransaction, emitInterruptedJob } from '../src/postgres-job-store.mjs';
import { writeJsonEvent } from '../src/event-log.mjs';

export async function transferSqlite(filename, store, { onEvent = () => {} } = {}) {
  // Source is read-only. Stop the old application before taking this snapshot.
  const source = new DatabaseSync(filename, { readOnly: true });
  let jobs;
  let keys;
  try {
    source.exec('BEGIN');
    const hasCorrelation = source.prepare('PRAGMA table_info(jobs)').all()
      .some((column) => column.name === 'creation_correlation_id');
    jobs = source.prepare(`SELECT *, ${hasCorrelation ? 'creation_correlation_id' : 'NULL'}
      AS correlation_id FROM jobs ORDER BY rowid`).all();
    keys = source.prepare('SELECT * FROM job_idempotency_keys').all();
    source.exec('COMMIT');
  } finally { source.close(); }

  // All-or-nothing, fail on conflicts instead of silently overwriting new data.
  const recovered = await inTransaction(store.pool, async (db) => {
    const changed = [];
    for (const row of jobs) {
      // The old application is stopped: in-flight Jobs have no live owner.
      // Finalize them within the import transaction, rather than waiting for
      // a startup recovery that has already run in the receiving application.
      const interrupted = ['collecting', 'processing'].includes(row.status);
      const status = interrupted ? 'failed' : row.status;
      const result = interrupted
        ? JSON.stringify({ code: 'job_interrupted', items: [], sourceFailures: [] }) : row.result_json;
      const inserted = await db.query(`INSERT INTO jobs
        (id, editor_id, status, request_json, result_json, creation_correlation_id)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, creation_correlation_id`,
      [row.id, row.editor_id, status, row.request_json, result, row.correlation_id]);
      if (interrupted) changed.push(...inserted.rows);
    }
    for (const row of keys) {
      await db.query(`INSERT INTO job_idempotency_keys
        (editor_id,key,request_hash,job_id,expires_at) VALUES ($1,$2,$3,$4,$5)`,
      [row.editor_id, row.key, row.request_hash, row.job_id, row.expires_at]);
    }
    return changed;
  });
  for (const row of recovered) emitInterruptedJob(onEvent, row);
  return { jobs: jobs.length, idempotencyKeys: keys.length };
}

async function main() {
  const filename = process.argv[2];
  if (!filename) throw new Error('Provide the stopped SQLite database filename');
  const store = await PostgresJobStore.open(process.env.DATABASE_URL);
  try { console.log(JSON.stringify(await transferSqlite(filename, store, { onEvent: writeJsonEvent }))); }
  finally { await store.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { console.error('migration_failed: source and target left intact; check configuration and conflicts'); process.exitCode = 1; });
}
