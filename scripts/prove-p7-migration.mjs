import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteJobStore } from '../src/sqlite-job-store.mjs';
import { PostgresJobStore } from '../src/postgres-job-store.mjs';
import { createDispatcher } from '../src/job-store-runtime.mjs';
import { transferSqlite } from './migrate-sqlite-to-postgres.mjs';

const directory = mkdtempSync(join(tmpdir(), 'p7-migration-'));
const filename = join(directory, 'old.sqlite');
let old;
let target;
try {
  const sources = JSON.parse(readFileSync(new URL('../config/sources.example.json', import.meta.url)));
  const { dispatcher } = createDispatcher({ sources });
  const request = { editorId: 'demo-editor', idempotencyKey: randomUUID(), from: '2026-12-19', to: '2026-12-19',
    sourceIds: ['website'], correlationId: randomUUID() };
  old = new SqliteJobStore(filename);
  const { job } = old.createJob(request);
  await old.runNext(dispatcher);
  const original = old.getJob({ editorId: request.editorId, jobId: job.id });
  assert.equal(original.status, 'completed');
  assert.equal(original.result.items.length, 1);
  old.close(); old = null;
  target = await PostgresJobStore.open(process.env.DATABASE_URL);
  const transfer = await transferSqlite(filename, target);
  const origin = process.env.PROOF_API_URL ?? 'http://127.0.0.1:3000';
  const headers = { authorization: 'Bearer local-demo-token' };
  const response = await fetch(origin + '/jobs/' + job.id, { headers });
  assert.equal(response.status, 200);
  const view = await response.json();
  assert.equal(view.status, original.status);
  const resultResponse = await fetch(origin + view.resultUrl, { headers });
  assert.equal(resultResponse.status, 200);
  const result = await resultResponse.json();
  assert.deepEqual(result.items, original.result.items);
  const replay = await target.createJob(request);
  assert.equal(replay.created, false);
  assert.equal(replay.job.id, job.id);
  const row = (await target.pool.query('SELECT creation_correlation_id FROM jobs WHERE id=$1', [job.id])).rows[0];
  assert.equal(row.creation_correlation_id, request.correlationId);
  console.log(JSON.stringify({ check: 'sqlite_to_postgres_via_http', ...transfer, jobId: job.id,
    httpStatus: response.status, resultHttpStatus: resultResponse.status, status: view.status,
    items: result.items.length, sameResult: true, idempotencyPreserved: true, creationCorrelationPreserved: true }));
} catch {
  console.error('p7_migration_proof_failed'); process.exitCode = 1;
} finally {
  old?.close();
  await target?.close();
  rmSync(directory, { recursive: true, force: true });
}
